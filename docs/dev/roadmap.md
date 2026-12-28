# KestrelDock Unified Development Roadmap

> - **Document status:** Active canonical roadmap (reconciled against `main` on 2026-12-27, including P34/P41 delivery and install/security/extraction hardening)
> - **Source baseline:** v0.11.0 / `0404e0b` (pre-fix source baseline; final fix verification is recorded in `docs/dev/bug-tracker.md`)
> - **Baseline branch:** `main`
> - **Historical node baseline (last verified 2026-12-25, not a current fleet probe):** `kdk-hub`, `nanjing-vps`, `shanghai-vps` on `v0.9.6`; `gcp-us`, `tokyo-vps` on `v0.9.5`; `mac-m5` on `v0.9.4` (unmanaged); `allen-laptop` intermittent/offline
> - **Source baseline date:** 2026-12-27
> - **Positioning:** Personal and small-team distributed Agent + Workflow control plane — personal-first defaults (`trust_mode: personal`) with opt-in team governance (`trust_mode: team`).
> - **Purpose:** Maintain the single audited source of truth across completed foundations (P8–P15, P17 Hub/CI, P18, P19A, P20–P28, P26 Phase 1 + `5799de8` hardening) and remaining open/deferred workstreams (`P26.8` bootstrap & cross-platform managed-layout convergence, `P16` Video Product Promotion MVP, `P26.7` opt-in auto-rollout scheduler runtime wiring, `P17.2–P17.3/P17.7` static multi-package editions, `P19` Track B team governance, and follow-up operational items).

---

## 1. Product direction

KestrelDock (KDK) is moving toward a **distributed Agent and Workflow execution platform**.

The target system combines two execution engines that share the same control plane, security model, worker adapters, tools, nodes, artifacts, and observability:

1. **Agent Engine — adaptive execution.** Agents reason within explicit task boundaries, select authorized tools, react to observations, recover from bounded failures, and delegate work to other registered Agents when appropriate.
2. **Workflow Engine — repeatable production.** Versioned workflows define stable business processes, typed inputs/outputs, dependencies, quality gates, approvals, retries, and deliverables. Workflow nodes may invoke Agents, deterministic Workers, tools, or nested approved workflows.

The engines are complementary, not competing. A workflow can invoke an Agent for a creative or uncertain step. An Agent may request an approved workflow for a repeatable sub-process. Both remain subject to KDK policy and resource limits.

### 1.1 Responsibility boundary

| Layer | Primary responsibility | Must not become |
|---|---|---|
| Cloud Supervisor / customer-facing model | Understand customer intent, own the business objective, agree acceptance criteria, create the top-level task, communicate with the customer, decide business-level trade-offs | A component that must micromanage every tool call and machine-level operation |
| KDK Control Plane | Validate Task Contracts, select execution mode, resolve Agent/workflow versions, enforce policy, route work, allocate nodes, persist state and audit evidence | A second customer-facing planner with conflicting business goals |
| KDK Agent Runtime | Make bounded execution-level decisions, use authorized tools, interpret results, propose subtask delegation, verify progress | An unrestricted agent with authority to redefine the customer goal or bypass policy |
| KDK Workflow Runtime | Execute a version-pinned process, enforce dependencies and gates, manage artifacts, retries, approvals and resumability | An opaque script chain without typed contracts or execution evidence |
| Worker / Tool / Model adapters | Perform concrete model, CLI, MCP, script, media, build, test and file operations | An independent authority that changes task intent or permissions |
| Node infrastructure | Provide CPU/GPU, memory, storage, OS isolation, networking and runtime capacity | A source of implicit permissions |

**Core rule:** the cloud owns *what outcome is required*; KDK owns *how the authorized execution is carried out safely and efficiently*.

KDK may adapt the execution plan inside the submitted constraints. Changes to business goals, acceptance criteria, protected data scope, permission level, production deployment or other high-impact actions require explicit authorization or a new Cloud Supervisor decision.

### 1.2 Execution modes

Every submitted task should resolve to one of four explicit modes:

| Mode | Use when | Execution behavior |
|---|---|---|
| `deterministic` | The operation is known and repeatable: build, test, file conversion, fixed script, media rendering | Directly execute a deterministic Worker or tool |
| `agent` | The path is uncertain: diagnosis, research, code understanding, investigation | Run one or more bounded Agents with tool use and feedback |
| `workflow` | The business process is mature and repeatable | Execute a published, versioned workflow |
| `hybrid` | The process is fixed but includes uncertain steps | Workflow controls the stages; Agent nodes handle bounded decisions inside individual stages |

Do not force simple deterministic operations through an LLM. Do not let an Agent improvise the structure of a production workflow that should remain fixed.

### 1.3 Workflow portability and compute-node placement

Workflow portability and execution mode are separate dimensions. A Workflow can be fixed and repeatable while still being portable across the fleet, or deliberately restricted to a specific node or node pool.

Every published Workflow must declare an execution scope:

| Scope | Meaning | Placement behavior |
|---|---|---|
| `fleet_portable` | No fixed node identity; runs anywhere that satisfies its declared requirements | Scheduler selects compatible healthy nodes across the enabled fleet |
| `pool_restricted` | Runs only within an explicitly allowed node pool, tag set or policy-defined group | Scheduler selects only from the permitted pool |
| `node_restricted` | Runs only on one or more explicitly allowed node IDs | Scheduler may choose only from the allowlisted nodes; a strict single-node pin must not silently move elsewhere |

A Workflow also declares a placement strategy independently:

| Strategy | Meaning | Typical use |
|---|---|---|
| `single_node` | Keep all nodes of the Workflow on one eligible node | Local data, tightly coupled tools or a single-node runtime |
| `per_stage` | Select an eligible node independently for each stage | Most heterogeneous workflows |
| `multi_node` | Intentionally distribute stages or parallel branches across multiple nodes | Parallel generation, batch processing and multi-stage production |

This separation permits a general Workflow, a Workflow restricted to GPU-capable nodes, and a Workflow restricted to a specific node group to use the same Workflow engine and contracts.

**Node requirements must be capability-based, not hostname-based by default.** A Workflow or node may declare:

- Hard requirements: OS/architecture, CPU and memory floor, GPU class or memory, required backend/model, installed executable/tool version, enabled Worker role, storage floor, data residency/trust zone, network policy, device availability and required local assets.
- Soft preferences: preferred accelerator, model/backend, region, cache locality, available capacity, lower queue pressure or cost/latency preference.
- Stage overrides: requirements stricter or different from the Workflow-level defaults.

Hard requirements determine eligibility. Soft preferences affect ranking only after eligibility is established. Missing, stale or unverified evidence for a hard requirement is **unknown** and must fail closed; it must never be interpreted as a match. Use the existing ResourceProfile, WorkerHealth, storage telemetry, Role/Agent capability evidence and federation metadata as inputs, with freshness and confidence preserved.

**Placement and fallback rules:**

1. A general Workflow may run on any compatible node; it must not be tied to a machine name.
2. A restricted Workflow may run only on its declared pool or node allowlist. A caller cannot broaden that scope through a task request.
3. A distributed Workflow resolves placement per stage or branch, but each stage must satisfy both Workflow-wide and stage-specific constraints.
4. On node failure, fail over only to another eligible node inside the original scope. A strict single-node pin, local-only data boundary, licensed runtime or device-bound task must stop or request intervention rather than silently move.
5. The run snapshot records the declared scope, hard/soft requirements, eligible-node evidence, selected node per stage, reason codes and any reassignment.
6. Artifacts cross node boundaries by authorized artifact references and verified checksums, not assumptions about a shared filesystem. Data policy and trust-zone restrictions apply to every transfer.
7. Node identity is an execution decision, not an Agent permission. Selecting a capable node never grants additional tools, credentials, network access or permission tier.

**Examples:** a document-summary Workflow can be `fleet_portable`; an image/video-generation Workflow can be `pool_restricted` to GPU-capable nodes; a Workflow requiring a locally licensed editing application can be `node_restricted`; a video production Workflow can use `per_stage` placement, sending planning to general nodes, generation to accelerator nodes and deterministic assembly to nodes with the required media toolchain.

---

## 2. Baseline and current implementation

This section records the inspected state at the baseline. It is not a claim that all features have been re-tested in this roadmap authoring task.

### 2.1 Completed foundations

| Area | Status at baseline | Existing implementation / evidence |
|---|---|---|
| P6 unified asset index and P6.2 asset duplicate / CoW work | Complete | `docs/dev/observability-assets-and-lifecycle.md` and existing asset registry |
| P7 storage and disk monitoring foundation | Complete | Existing storage monitoring |
| P8 capacity management and storage-aware scheduling | Complete | Fleet growth, forecasting, alerts, capacity-aware placement and Dashboard |
| P9 Worker health and resilient scheduling | Complete | Resource profiles, dynamic placement, health, recovery, fair queues and manual scaling recommendations |
| P10.2 permission tiers | Complete | Role permission tiers and checks at admission and execution |
| P10.3 credential hygiene | Complete | Existing secret handling and redaction controls |
| P10.4 task audit trail | Complete | Existing task audit trail |
| P10.5 fault recovery | Complete | Existing recovery and reconciliation behavior |
| P10.6 security regression suite | Complete | Existing security tests |
| P11.1 Agent Registry | Complete | `dispatcher/core/agent-registry.ts` |
| P11.2 Agent Capability Profiles | Complete | `dispatcher/core/agent-capability-profile.ts` |
| P11.3 Agent task routing | Complete | `dispatcher/core/agent-routing.ts` |
| P11.4 Agent workflow DAG foundation | Complete | `dispatcher/core/agent-workflow.ts`, Dispatcher/Web/MCP workflow lifecycle APIs |
| P11.5 Agent quality metrics | Complete | `dispatcher/core/agent-quality-metrics.ts` |
| P11.6 Agent versioning | Complete | Registry V2 catalog, release and rollout metadata |
| P12.1 centralized task logs | Complete | Structured event metadata, node-aware log collection, provenance checks and bounded buffering |

P11 provides important primitives, but it does not mean the full target Agent platform is finished. The current workflow foundation is a caller-defined DAG; the next roadmap adds constrained adaptive execution and a productized Workflow platform on top of it.

### 2.2 Known implementation boundaries

- `GenericAgentAdapter` already has a bounded model/tool interaction loop. Build on it; do not replace it without evidence.
- Agent identity, capability declaration, routing, versioning and quality reporting already exist. Extend their contracts compatibly.
- P11.4 already supports versioned workflow specifications, dependency graphs, persistence, lifecycle controls, failure policies and explicit resume semantics. Preserve this behavior.
- The existing workflow graph is DAG-oriented. Do not assume arbitrary cycles or unbounded rework loops are supported.
- P41 Dashboard v3 (`web/` → `dist/web/`) is the sole Web Dashboard served at `/` (with `/v3` → `/` 302 redirect and `/legacy` → `/` 302 bookmark redirect only; legacy v2 HTML and `dispatcher/web/ui*` were removed in Phase 4B). Remote browser access enforces `/auth/session` + `/auth/login` + `/auth/session/end`, Bearer-token parity and multi-tenant ACL when `allowRemote=true`.
- Current Agent quality metrics are historical/reporting metrics; runtime verification (`P14.5`) is deterministic/evaluator-based rather than an online continual-learning loop.
- P12.1–P12.6 observability and guarded ops are complete (`P13.2`–`P13.6`), and P13.1 cross-platform sandbox standardization (macOS Seatbelt, Linux Bubblewrap + `LinuxInferenceBroker`, Windows `windows_restricted` Job Object, and fail-closed Docker) is complete across all three platforms.
- Generative media output is inherently variable. Workflow stability means stable process, constraints, artifact contract and quality gates—not byte-identical generated video for every run.

### 2.3 Repository baseline and multi-node hygiene

Reconciled baseline (2026-12-23):

- `origin/main` at `package.json` `0.9.2` / HEAD `9f00cf6` is the canonical synchronized source baseline across `kdk-hub` (Linux x64 Hub) and `mac-m5` (Apple M5 Max 128 GB, oMLX ready). Running `kdk-serve` daemons are upgraded explicitly via P26 `DeploymentCore` or operator-authorized restarts per Rule 8.
- `mac-m5` remains an active development and local-inference node excluded from automated Hub production deployment unless explicitly authorized.
- Windows validation nodes: `allen-winpad` (Windows 11 `10.0.26300`, `win32/x64`, no Docker daemon) served as the P23 hardware validation node, and `allen-laptop` verified live `v0.9.2` `DeploymentCore` upgrade plus Watchdog auto-rollback under P26 Phase 1.
- Federated VPS nodes (`gcp-us`, `tokyo-vps`, `nanjing-vps`, `shanghai-vps`) are registered over Tailscale; rolling daemon upgrades remain explicit operator actions per Rule 8.

---

## 2.4 Built-in role permission governance (normative)

Built-in role permission configuration is a product security contract, not an operator-side deployment tweak. The canonical source of truth is each built-in roles/**/role.yaml file in the repository. Safe defaults must ship with the product; a fresh install or upgrade must never require a manual post-deployment permission edit to become safe or usable. User-level role overrides continue to take precedence for intentional customization, but they must not be used to conceal unsafe built-in defaults.

Every built-in role must explicitly declare permission_tier, sandbox_profile, write_access, and data_policy. Apply least privilege using the monotonic tier hierarchy read < write < execute < deploy < admin: inspection roles receive read; artifact/file creation roles receive only write; local code/test execution is constrained to execute and an isolated no-network workspace; fixed-purpose fleet operations receive deploy; no built-in role receives admin. Higher tiers must never be assigned merely to make a tool appear available.

The role tool allowlist, permission tier, sandbox profile, workspace write mode, and data policy must agree. Every deterministic tool must have an explicit registered minimum permission tier; unknown tools fail closed. A role must not advertise deterministic operations above its grant. `write_access: none` means no workspace writes; `artifacts_only` permits only run artifact output and not project-workspace mutation; `workspace_direct` permits confined direct workspace operations inside `allowed_workspaces` without requiring a Git repository (used by `general/tool_runner`, while `/mcp/ro` still blocks mutating tools individually); `isolated_worktree` is allowed only with `sandbox_profile: worktree_rw_no_net`. `local_only` is the default data boundary. `cloud_allowed` is an explicit exception reserved for documented integrations that need remote service access (currently the Google Workspace assistant).

Any addition or modification of a built-in role, tool allowlist, permission tier, sandbox profile, write mode, or data policy must update the complete built-in role permission matrix and regression tests, pass the role-policy and type/build test suites, and receive review before release. Tests must load the built-in registry with an empty user-override directory so local overrides cannot mask the shipped defaults.

## 3. Carry-over work from the previous roadmap

The following items were still open in the previous P8–P12 optimization roadmap and are carried into this unified roadmap so they remain tracked.

### 3.1 P10.1 — Cross-platform sandbox standardization

**Current status: Complete as P13.1 on 2026-12-21.** Both the Windows track (`allen-winpad` under P23) and the Linux unprivileged Bubblewrap service-account + `LinuxInferenceBroker` track (`kdk-hub` under `ubuntu` UID 1000) are implemented, verified, and published in `docs/ARCHITECTURE.md` Section 3.1. See Section 5 (`P13.1`) for the canonical completion record.

**Acceptance:** Linux service-account behavior and inference access have a reviewed, least-privilege solution; Windows validation is completed or remains an explicitly accepted, documented deferral; no platform is reported as sandboxed more strongly than runtime evidence supports. Security review and platform tests pass.

### 3.2 P12.2 — Log lifecycle

**Current status: Complete as P13.2 on 2026-12-18.** Log retention, size budgets, rotation/compression, audit protection and dry-run inventory are implemented in the existing logging and lifecycle managers. See the P13.2 implementation record below.

**Acceptance:** log growth is bounded by documented policy; dry-run output is inspectable; actual deletion remains separately approved, scoped and auditable.

### 3.3 P12.3 — End-to-end task tracing

**Current status: Complete as P13.3 on 2026-12-19.** This historical carry-over is closed by the canonical implementation and verification recorded in the P13.3 section; do not maintain a parallel implementation checklist here.


- [x] Propagate trace/correlation identifiers from task submission through scheduling, Agent selection, child tasks, tools, artifacts, retries, approvals and completion.
- [x] Represent parent/child Agent tasks and workflow/node relationships in a queryable timeline.
- [x] Correlate local and federated node events without trusting caller-supplied node identity.
- [x] Support resuming trace inspection from a cursor without duplicate or missing events.

**Acceptance:** an operator can reconstruct one task's timeline across Cloud submission metadata, KDK, Agents, Workers, tools, nodes and artifacts. Missing remote evidence is marked unavailable, not fabricated.

### 3.4 P12.4 — Unified metrics

**Current status: Complete as P13.4 on 2026-12-19.** This historical carry-over is closed by the canonical implementation and verification recorded in the P13.4 section; do not maintain a parallel implementation checklist here.


- [x] Standardize task, Agent, workflow, node, queue, storage, backend, tool and artifact metrics.
- [x] Define units, labels, cardinality, sampling, freshness and retention.
- [x] Distinguish measured values from declared, inferred, stale or unavailable values.
- [x] Make APIs and Dashboard use the same metric names and semantics.

**Acceptance:** metrics can be compared across nodes and execution modes without silently mixing unknown values with zero or mixing task-level and node-level attribution.

### 3.5 P12.5 — Operations event center

**Current status: Complete as P13.5 on 2026-12-19.** This historical carry-over is closed by the canonical implementation and verification recorded in the P13.5 section; do not maintain a parallel implementation checklist here.


- [x] Normalize alerts, failures, recoveries, releases, resource pressure and policy denials.
- [x] Group duplicate events and expose incident lifecycle: detected, acknowledged, mitigated, resolved.
- [x] Link incidents to task traces, Agent/workflow runs and supporting evidence.
- [x] Keep event retention bounded and protect security/audit events.

**Acceptance:** operators can see active incidents, their evidence, affected runs/nodes and recovery history.

### 3.6 P12.6 — Guarded operations automation

**Current status: Complete as P13.6 on 2026-12-19.** This historical carry-over is closed by the canonical implementation and verification recorded in the P13.6 section; do not maintain a parallel implementation checklist here.


- [x] Generate diagnostic bundles and evidence-backed recommendations.
- [x] Add runbooks for reversible, low-risk actions.
- [x] Require explicit approval for destructive, privilege-changing, production, credential or deployment operations.
- [x] Record proposed action, policy decision, approver, execution result and rollback/evidence where applicable.
- [x] Default to recommendation-only when risk or evidence is unclear.

**Acceptance:** automation is policy-gated, auditable, bounded and never silently expands permissions. A recommendation is not an execution authorization.

---

## 4. Roadmap execution rules

These rules apply to every numbered work item below.

1. Work on one numbered item at a time. Do not start the next item until the current item is implemented, reviewed and its required verification is complete.
2. Before each item, inspect the current source and existing contracts. Reuse completed P8–P12/P11 modules rather than creating parallel implementations.
3. Keep CLI, HTTP, MCP, configuration and persisted-state contracts backward-compatible unless a versioned migration is part of the item.
4. Every item must include focused tests, `npm run typecheck`, `npm test`, `git diff --check` and a security/diff review. Run platform-specific tests on the relevant host. Record skipped tests and blockers accurately.
5. Update this document after each item with status, implementation notes, changed files, verification commands/results, and deferred issues. This document becomes the forward-planning source of truth after it is accepted.
6. Do not weaken permission tiers, sandbox boundaries, trust zones, credential controls or data-policy enforcement to make a feature work.
7. Unknown, missing, stale or unreachable telemetry is unknown—not zero, success or healthy.
8. Do not execute destructive operations, production deployments, release publication, credential rotation or live service configuration changes without separate explicit authorization.
9. External model/tool calls must be bounded by timeout, retry, concurrency, token/cost and output-size budgets.
10. Preserve execution evidence. Never report a workflow or Agent run as succeeded solely because a process returned zero; verify its declared outputs and acceptance criteria.
11. If a prerequisite environment is unavailable, record the blocker and retain the item as incomplete. Do not silently skip or mark it complete.
12. Keep the existing P8/P9/P11 functionality operational throughout the migration.

### 4.1 Required implementation record per item

For each completed item, record:

- Status and date.
- Objective and acceptance criteria.
- Design decision and compatibility impact.
- Changed files and public API/schema changes.
- Focused tests and results.
- Typecheck/build/full-suite results.
- Platform-specific validation.
- Security and failure-mode review.
- Deferred issues and known limitations.

---

## 5. P13 — Security, observability and fleet capability foundation

**Goal:** finish the inherited P10.1 and P12.2–P12.6 obligations before broadening autonomous execution and workflow production.

### P13.1 — Finish P10.1 sandbox standardization

> **Status: Complete — 2026-12-21.** Verified across macOS (`mac-m5`), Windows 11 (`allen-winpad`, `10.0.26300` under P23), and Linux (`kdk-hub`, Ubuntu 24.04 kernel `6.8.0` under unprivileged `ubuntu` UID 1000).

- [x] Resolve the Linux unprivileged Bubblewrap service-account blocker through a reviewed host/container configuration or supported alternative; do not run the service as root by default. (Delivered `scripts/linux/setup-bwrap-apparmor.sh` installing Ubuntu's standard narrowly scoped `/etc/apparmor.d/bwrap` profile granting `userns,` strictly to `/usr/bin/bwrap` while keeping `kernel.apparmor_restrict_unprivileged_userns=1` enforced host-wide, `kdk-serve` running as unprivileged `ubuntu`, and zero `docker` group elevation; verified live on `kdk-hub`.)
- [x] Design the Linux local-inference broker and explicit egress allowlist for `readonly_local_only`; ensure the broker does not become a general-purpose network tunnel. (Delivered `dispatcher/platforms/linux-inference-broker.ts` (`startLinuxInferenceBroker`): per-run `0600` Unix domain socket mounted inside `bwrap --unshare-net` at `/tmp/.kdk-broker/inference.sock`, per-run random Bearer token, strict loopback-only HTTP upstream validation, closed allowlist of `GET /v1/models` and `POST /v1/chat/completions`, blocking `CONNECT`/PUT/DELETE/traversal/proxy URIs/non-loopback hosts, and honest `linux_bwrap_network_none_broker:readonly_local_only` reporting.)
- [x] Test filesystem, process, network and cleanup boundaries under the actual KDK service account. (Verified live under unprivileged `ubuntu` UID 1000 in `tests/unit/linux-sandbox-broker.test.ts`: `EROFS` on `workdir`, isolated private `/tmp`, isolated PID namespace, `--unshare-net` blocking direct host loopback TCP, allowlisted broker `POST /v1/chat/completions` -> `200`, forbidden `/api/nodes` -> `403`, and clean socket-dir removal.)
- [x] Add a Windows test node and validate the selected Windows sandbox provider and fallback behavior. (`allen-winpad` live-verified on 2026-12-21: `windows-generic` / `windows_restricted` Job Object tree-kill, RO workdir guard, per-run temp cleanup, and strict `docker` fail-closed when daemon absent.)
- [x] Complete symlink-parent, protected-path, mount overlap and temporary-directory tests across supported platforms. (Verified on Linux `kdk-hub` and native Windows 11 `allen-winpad`: final & ancestor symlink/NTFS Junction rejection, drive-letter case & `\\?\` overlap normalization, and per-run temp cleanup.)
- [x] Publish a platform/profile capability matrix derived from live probes. (Published in `docs/dev/sandboxes-and-platforms.md` and `docs/dev/architecture.md` with live `mac-m5`, `kdk-hub`, and `allen-winpad` evidence.)

**Acceptance:** all claimed sandbox capabilities have runtime evidence; unsupported configurations fail closed or are clearly marked unsandboxed; no root/Docker-socket privilege shortcut is introduced. P13.1 remains a gate before enabling less-restricted or broader autonomous execution.

### P13.2 — Complete P12.2 log lifecycle

> **Status: Complete — 2026-12-18.** Implemented on `kdk-hub` only; no production cleanup was executed.

- [x] Define log classes, retention defaults, size budgets and rotation/compression policy.
- [x] Protect audit and active-run records.
- [x] Implement inventory and dry-run reports before any cleanup execution.
- [x] Add bounded-storage tests and safe behavior for locked, missing or partially written files.
- [x] Require explicit operator `--apply` and audit evidence for actual quarantine/purge operations.

**Implemented policy:**

| Log class | Active/rotation limit | Retention | Compression | Per-run bound |
|---|---|---:|---|---:|
| Worker logs (`worker.log`, `.1`–`.3`) | 5 MiB per file; 3 rotated segments plus active | 7 days | None | 20 MiB |
| Task event mirror (`events.jsonl` plus timestamped archives) | 5 MiB per file; 3 archives plus active | 30 days | Gzip preferred; plain JSONL fallback if gzip would exceed the file cap | 20 MiB raw |

The 20 MiB event figure is the retained raw mirror budget before compression; on-disk compressed archives are normally smaller. A single event larger than the active mirror cap remains in SQLite but is not copied into JSONL. Event mirror rebuild restores only the newest complete lines that fit the active-segment cap.

`task_events` in SQLite is the canonical, append-only task event/audit journal; rotating, truncating or rebuilding `events.jsonl` never deletes canonical event records. `lifecycle-audit.jsonl` is also excluded from cleanup candidates. Active, queued/retry, pending-approval/review, pinned, active-project and recently failed runs remain protected by the existing lifecycle policy.

The existing `/api/storage/plan` dry-run now reports worker/event inventory counts and bytes, retention days, per-file cap, rotation count, per-run budget, compression policy, protected audit stores, candidates, protected/skipped counts and warnings. Unreadable/locked files, non-regular paths, orphan run logs and incomplete JSONL tails are skipped with warnings rather than proposed for cleanup. CLI/default `kdk logs` and Web task-event SSE read the canonical SQLite cursor API; `--raw` continues to read the bounded worker log and detects replacement/truncation.

Actual lifecycle changes remain opt-in: `kdk retention run --apply` moves eligible files to a reversible quarantine; `kdk retention purge --apply` is a separate operator action after the configured 7-day recovery window and verifies file identity/content (including SHA-256) before deletion, with audit evidence. The default remains dry-run. No quarantine, purge, or production data cleanup was run as part of this task.

**Changed files:** `dispatcher/cli/index.ts`, `dispatcher/core/config.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/lifecycle-manager.ts`, `dispatcher/core/log-manager.ts`, `dispatcher/core/state-store.ts`, `dispatcher/web/server.ts`, `tests/integration/state-store.test.ts`, `tests/unit/lifecycle-fleet-manager.test.ts`, `tests/unit/lifecycle-manager.test.ts`, `tests/unit/lifecycle-policy.test.ts`, `tests/unit/log-manager.test.ts`, and this roadmap.

**Verification scope and limitations:** Linux `kdk-hub` runtime and test coverage only. File-open failures and unreadable files are handled fail-closed; Windows mandatory-lock and cross-platform rename semantics were not validated because no Windows test environment exists. This limitation does not change the P13.1 deferral.

### P13.3 — Complete P12.3 end-to-end tracing

- [x] Standardize task, trace, workflow, workflow-node, parent-run, Agent and child-run identifiers.
- [x] Propagate IDs through dispatcher, scheduler, worker adapters, MCP, remote federation, tool calls and artifact creation.
- [x] Persist ordered events with cursor-based retrieval and restart-safe semantics.
- [x] Add trace views for one task and its child Agent/workflow runs.
- [x] Redact credentials and sensitive payloads; store references and summaries instead of unrestricted raw prompts/results where appropriate.

**Acceptance:** complete, queryable execution timeline for local and federated runs; uncertain or unavailable evidence is explicit.

**Acceptance verification:** P13.3.1–P13.3.8 validate local and federated trace identity, ordered/cursor event retrieval, parent/child Agent and Workflow timelines, tool/artifact lineage, structured/free-text redaction, process close/reopen, and abrupt writer-process SIGKILL recovery.

#### P13.3.1 — Canonical trace context and federation propagation

<badge>Complete — 2026-12-19</badge>

- [x] Introduce a stable `traceId` distinct from the per-request `correlationId`; legacy callers that only provide a correlation ID remain compatible.
- [x] Preserve the trace ID across child/batch task dispatch while retaining distinct per-child correlation behavior.
- [x] Add normalized optional `agentId` to the task audit context.
- [x] Propagate trace, correlation, parent-run, origin-node, workflow, workflow-node and Agent identifiers through authenticated federation headers.
- [x] Receive the identifiers as diagnostic-only metadata; authenticated `initiatorId` continues to come exclusively from the gateway token and no forwarded identifier changes authorization.
- [x] Verify end-to-end Hub-to-Worker persistence in task summaries and ordered task-event payloads.

**Changed files:** `dispatcher/core/types.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/remote-server.ts`, `tests/integration/state-store.test.ts`, `tests/integration/remote-federation.test.ts`, `tests/integration/dispatcher.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; `node --test dist/tests/integration/remote-federation.test.js` passed (7 passed, 0 failed); focused dispatcher integration passed (8 passed, 1 platform-specific skip); full `npm test` passed (368 aggregated cases: 366 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.2 — Trace-indexed cross-run event retrieval

- [x] Add a SQLite expression index over `audit_context.traceId`; preserve `task_events` as the authoritative append-only journal.
- [x] Add bounded, cursor-paginated trace event retrieval across multiple local run IDs, ordered by global event ID, with `run_id` included per event.
- [x] Expose the query through MCP `get_trace_events` without changing the existing per-run `get_task_events` contract.
- [x] Explicitly exclude legacy events without a trace ID; do not infer trace identity from correlation IDs during reads.
- [x] Verify cross-run aggregation, unrelated-trace exclusion, deterministic pagination, legacy-event exclusion and invalid trace-ID rejection.

**Implementation notes:** the expression index is created idempotently with StateStore schema initialization, so existing databases receive it on open without a table rebuild. This increment is local-node scoped; federated multi-node aggregation and cross-node cursor semantics remain open.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `tests/integration/state-store.test.ts`, `tests/integration/role-groups.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused StateStore and role-groups integration suites passed; full `npm test` passed (369 aggregated cases: 367 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.3 — Parent/child Agent and Workflow trace timeline

- [x] Index task audit-context trace IDs and query bounded run metadata without selecting prompts, request bodies or result payloads.
- [x] Preserve parent-run, Agent, Workflow and Workflow-node relationships in the timeline response.
- [x] Combine run hierarchy metadata with the P13.3.2 cursor-paginated event page.
- [x] Expose the timeline through Web `GET /api/traces/:traceId/timeline` and MCP `get_trace_timeline`.
- [x] Verify parent/child roots, Agent/Workflow metadata, event association, legacy/unrelated exclusion, invalid trace IDs and prompt non-disclosure.

**Implementation notes:** the timeline is local-node scoped. Run metadata is capped at 500 entries and reports truncation; events retain the independent global event-ID cursor. Cross-node hierarchy stitching remains open.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/integration/state-store.test.ts`, `tests/integration/role-groups.test.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused StateStore, role-groups and Web integration suites passed; full `npm test` passed (370 aggregated cases: 368 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.4 — Tool and artifact trace evidence hardening

- [x] Confirm adapter-originated tool/worker events receive the immutable task trace context through the central event journal path.
- [x] Emit a metadata-only `artifact_written` event after successful artifact persistence, carrying trace context, worker attribution, MIME type, size and checksum.
- [x] Keep artifact bytes out of audit events and retain existing text/JSON artifact redaction before writing.
- [x] Verify tool event trace propagation, adapter payload secret redaction, artifact event lineage and artifact-content non-disclosure.

**Implementation notes:** artifact events are emitted only when the owning task exists; legacy standalone artifact writes remain compatible. Event payloads contain metadata only, never artifact content. Broader restart-safe trace guarantees and federated artifact lineage remain open.

**Changed files:** `dispatcher/core/state-store.ts`, `tests/integration/state-store.test.ts`, `tests/integration/dispatcher.test.ts`, `tests/unit/run-asset-registry.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused StateStore, Dispatcher and RunAssetRegistry tests passed; full `npm test` passed (371 aggregated cases: 369 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.5 — Restart-safe trace timeline persistence

- [x] Verify trace-indexed run metadata and parent/child relationships survive StateStore close/reopen on the same SQLite database.
- [x] Verify trace event IDs and global ordering remain stable across restart.
- [x] Verify cursor continuation after restart returns only later events without duplicates or gaps.
- [x] Verify the per-run `events.jsonl` mirrors are not replayed or duplicated during StateStore reopen.

**Implementation notes:** SQLite remains the canonical event journal; `events.jsonl` remains a compatibility mirror and is not used to reconstruct or reassign trace identity during startup. This increment validates process-level close/reopen on the same durable store; power-loss/filesystem fault injection and multi-node recovery remain outside scope.

**Changed files:** `tests/integration/state-store.test.ts` and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused StateStore integration suite passed; full `npm test` passed (372 aggregated cases: 370 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.6 — Federated trace timeline aggregation

- [x] Query each enabled peer through its authenticated MCP endpoint without recursive fanout.
- [x] Merge local and remote trace events with deterministic timestamp/node/event ordering and node-qualified run/event identities.
- [x] Add an opaque vector cursor so each node advances independently without skipping prefetched events.
- [x] Probe enabled nodes before querying; report offline, invalid-telemetry, unsupported and failed peers as incomplete coverage rather than empty success.
- [x] Preserve parent-node references using trusted origin-node metadata and reject stale cursors when enabled-node topology changes.

**Implementation notes:** remote queries use `include_federated:false` to avoid recursive mesh fanout. Cursor offsets are per node; a deterministic k-way merge orders node-local ID-sorted pages by timestamp/node/event ID while preserving each node's ID prefix, preventing cursor skips even when clocks differ. Unavailable peers mark `coverage.complete=false` and keep `has_more=true` so the same cursor can be retried after recovery. Disabled peers are reported separately and excluded from the cursor topology; enabling/disabling a peer invalidates the old cursor and requires a fresh query.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/integration/remote-federation.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused remote-federation, Web, StateStore and role-groups suites passed; full `npm test` passed (372 aggregated cases: 370 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.7 — Structured and free-text audit redaction suffix coverage

- [x] Extend structured JSON field matching for compound/suffixed credential names (service secrets, OAuth tokens, API key values, password hashes, connection strings and JWT fields).
- [x] Extend free-text key/value redaction to common credential suffixes while preserving JSON structure.
- [x] Preserve benign usage metrics such as `prompt_tokens` and `token_count` rather than redacting every field containing the word token.
- [x] Verify the helper directly and through persisted StateStore event payloads.

**Implementation notes:** redaction is deliberately bounded to credential-bearing names and common suffixes; this does not claim to detect arbitrary secrets hidden in opaque binary payloads or semantically unlabelled prose. Existing PEM, bearer/basic, provider-key, URL-userinfo and registered-runtime-secret rules remain unchanged.

**Changed files:** `dispatcher/core/secret-hygiene.ts`, `tests/unit/secret-hygiene.test.ts`, `tests/integration/state-store.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused secret-hygiene and StateStore suites passed; full `npm test` passed (374 aggregated cases: 372 passed, 0 failed, 2 skipped); `git diff --check` passed.

#### P13.3.8 — Abrupt process-crash trace recovery

- [x] Use an isolated temporary SQLite WAL database and a separate writer process.
- [x] Commit task, trace event and artifact metadata, then terminate the writer with SIGKILL without calling StateStore.close().
- [x] Reopen the same database and verify task state, trace-indexed run metadata, event IDs/context and artifact bytes recover without duplicate journal entries.

**Implementation notes:** this validates abrupt process termination and SQLite WAL recovery after committed writes. The store currently configures `PRAGMA synchronous=NORMAL`; this test does not establish durability under host power loss, storage-controller cache loss or filesystem corruption. Those require a controlled fault-injection environment and remain deferred.

**Changed files:** `tests/integration/state-store.test.ts` and this roadmap.

**Verification:** `npm run typecheck` and `npm run build` passed; focused StateStore integration suite passed, including an isolated writer process terminated with SIGKILL while the SQLite WAL remained; recovery verified task status, indexed trace metadata, unique trace event IDs/context, single artifact metadata event, artifact size/checksum and exact artifact bytes; full `npm test` passed (375 aggregated cases: 373 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Known durability limitation:** StateStore currently configures `PRAGMA synchronous=NORMAL`. P13.3.8 validates recovery after an abrupt process SIGKILL with committed WAL contents, but this does not prove survival of host power loss, storage-controller cache loss or filesystem corruption. No such platform-level fault injection was performed; no power-loss durability guarantee is claimed.

### P13.4.1 — Versioned metric sample contract and unit registry

- [x] Define a versioned `MetricSampleV1` with subject kind, metric name/kind, numeric value, explicit unit, sample timestamp, producer source, confidence, attribution and optional freshness TTL.
- [x] Define subject dimensions for task, Agent, Workflow, Workflow node, Worker, Tool, node, queue, backend and artifact.
- [x] Add a stable initial metric catalogue covering existing task timing/model usage and the current node/worker/queue/backend/artifact measurements.
- [x] Add strict runtime validation for known metric definitions, finite values, counter/range constraints, IDs, timestamp, freshness and source/confidence; drop unknown fields.
- [x] Keep legacy `TaskMetrics`, `InferenceUsage`, `NodeResourceProfile` and `NodeWorkerHealthProfile` schemas unchanged for compatibility; do not fabricate missing measurements or costs.

**Implementation notes:** P13.4.1 establishes the shared type/registry/validation layer only. Existing legacy per-task metrics and node snapshot payloads are not migrated or re-stored in this increment; producer conversion, bounded retention and APIs are separate follow-ups.

**Changed files:** `dispatcher/core/types.ts`, `dispatcher/core/metrics.ts`, `tests/unit/metrics.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused metrics unit tests passed (6/6); full `npm test` passed (381 aggregated cases: 379 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.2 — Bounded metric sample storage and retention

- [x] Add an idempotent SQLite `metric_samples` table with indexes for metric/time and subject/time queries.
- [x] Bound gauge cardinality by coalescing same-series samples within a configured time bucket; preserve every counter observation as an independent row.
- [x] Configure a default 30-day retention, configurable sample cap (100,000 default) and gauge sample interval (60 seconds default).
- [x] Enforce retention and global row cap at startup, after each write and through an explicit prune method.
- [x] Add bounded ID-cursor listing and tests for coalescing, counter preservation, filtering, retention expiry and global cap.

**Implementation notes:** This step adds storage and limits only. Legacy `tasks.metrics_json` stays unchanged; producer migration, API exposure and dashboard consumption remain separate tasks. A gauge bucket retains the newest timestamp/value; counters are not bucket-coalesced so increments are not silently lost. Expired and over-cap rows are pruned oldest-first.

**Changed files:** `dispatcher/core/config.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/state-store.ts`, `tests/integration/state-store.test.ts`, `tests/unit/lifecycle-manager.test.ts`, `tests/unit/lifecycle-policy.test.ts`, `tests/unit/lifecycle-fleet-manager.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused StateStore and lifecycle manager/policy/fleet suites passed; full `npm test` passed (384 aggregated cases: 382 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.3 — Direct task and workflow metric producer projection

- [x] Project legacy per-task timing, token, model-call, tool-call, turn, TTFT and throughput values into the canonical sample store when task metrics are persisted.
- [x] Preserve producer provenance: Dispatcher-owned timing vs Worker-adapter usage; mark aggregate model-call totals as aggregate attribution.
- [x] Emit Agent and Workflow/Workflow-node execution samples only when a trusted audit context supplies the corresponding identity.
- [x] Omit zero-initialized/unknown token and call counters; emit cache ratio only when prompt-token usage is present.
- [x] Batch samples per transition and make metric projection best-effort so telemetry storage failure cannot reverse a committed task outcome.
- [x] Verify mapping, trace/node/role lineage and the absence of guessed Tool/Backend identities.

**Implementation notes:** `tasks.metrics_json` remains the compatibility source and is not rewritten. The sample projection runs after the task status/event transaction commits; metrics are a telemetry sidecar. Tool-call counts remain task-attributed because legacy metrics do not identify a stable individual tool subject; backend request counts are omitted because model-call totals can include extractor calls. Worker/instance identity and node snapshots are handled by later producer work.

**Changed files:** `dispatcher/core/metrics.ts`, `dispatcher/core/state-store.ts`, `tests/unit/metrics.test.ts`, `tests/integration/state-store.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused metrics and StateStore integration suites passed, including task projection, trusted Agent/Workflow lineage and telemetry-sidecar failure isolation; full `npm test` passed (387 aggregated cases: 385 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.4 — Node resource and scheduler queue metric producers

- [x] Project the existing `NodeResourceProfile` CPU, memory and disk measurements into node-subject metric samples.
- [x] Project current scheduler queue depth/limit, model/tool queue depths and active model/tool slots into queue-subject samples.
- [x] Preserve `sampled_at`, 30-second freshness TTL, per-dimension confidence and source (`node_probe` vs `scheduler`).
- [x] Mark computed per-core load and used-percent values as derived; omit null/unavailable fields and all unmeasured GPU runtime metrics.
- [x] Persist snapshots best-effort from `Dispatcher.getStatus()` so a metrics storage failure does not affect status/health responses.
- [x] Verify the mapping helper and status-to-store wiring in integration coverage.

**Implementation notes:** this samples the local node only when its existing status path collects a fresh resource profile; periodic scheduler updates without a status read are not independently sampled. Gauge time-bucket coalescing and retention are handled by P13.4.2. Node hardware/GPU values remain limited to measurements already exposed by `NodeResourceProfile`.

**Changed files:** `dispatcher/core/metrics.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/metrics.test.ts`, `tests/integration/pi-fallback.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused metrics and PI fallback integration suites passed (12 tests); full `npm test` passed (388 aggregated cases: 386 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.5 — Direct Tool, Backend and Artifact execution metrics

- [x] Record workspace and MCP tool invocation counters and execution durations with stable opaque Tool subject IDs and trusted task context.
- [x] Record direct `chatCompletion()` request counts and measured end-to-end request latency per configured Backend; do not reuse health-check latency.
- [x] Record Artifact write counts and persisted byte sizes using stable opaque Artifact subject IDs; retain artifact bytes/content/path out of metric labels.
- [x] Preserve source (`tool_executor`, `model_backend`, `artifact_store`), measured confidence and direct attribution; make metric writes best-effort.
- [x] Verify PI fallback workspace/backend measurements and StateStore artifact metric evidence.

**Implementation notes:** Backend request counts are specific to GenericAgent's direct InferenceBackend calls; other adapters without equivalent direct backend calls are not inferred. Tool identity is hashed into a stable opaque subject ID; names and arguments are not placed in samples. Backend health-check latency remains a separate health signal and is not mixed into request latency.

**Changed files:** `dispatcher/adapters/generic-agent.ts`, `dispatcher/core/metrics.ts`, `dispatcher/core/state-store.ts`, `tests/integration/pi-fallback.test.ts`, `tests/integration/state-store.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused metrics, StateStore and PI fallback integration suites passed; full `npm test` passed (388 aggregated cases: 386 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.6 — Local metric query APIs (Web and MCP)

- [x] Expose canonical metric definitions and explicit unit/aggregation metadata through Web and read-only MCP tools.
- [x] Expose bounded Web/MCP sample queries with metric-name, subject-kind/ID, ISO time-window and ID-cursor filters.
- [x] Reject unknown metric names, invalid subjects/timestamps, reversed time windows, malformed cursors and limits outside 1–500.
- [x] Return explicit `scope=local_node` and `node_id`; do not imply local results are fleet-wide or complete across peers.
- [x] Verify filtered query, stable cursor pagination, definitions and invalid-parameter rejection through Web integration tests; register both MCP read tools.

**Implementation notes:** this increment intentionally exposes local-node query semantics only. The Web API inherits the existing loopback-by-default/explicit-remote-bind boundary; MCP inherits the remote gateway's authenticated bearer/OAuth and read-only tool filtering. Federated aggregation/coverage and Dashboard rendering are separate follow-ups.

**Changed files:** `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/metrics.ts`, `dispatcher/core/state-store.ts`, `dispatcher/web/server.ts`, `tests/integration/role-groups.test.ts`, `tests/integration/web.test.ts`, `tests/unit/metrics.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; focused metrics, Web API and MCP registry suites passed (15 tests); full `npm test` passed (389 aggregated cases: 387 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.7 — Dashboard Metrics view

- [x] Add an independent Metrics navigation view with English and Chinese labels.
- [x] Consume the bounded latest-samples endpoint rather than scanning full metric history.
- [x] Display explicit local-node scope, sample/series totals, fresh/stale/unknown-TTL counts and last update time.
- [x] Provide metric filtering, an SVG trend view for one subject series, and a recent-samples table with source, confidence and freshness.
- [x] Keep rendering text-only for sample fields and construct SVG nodes through DOM APIs; do not interpolate untrusted sample data into HTML.
- [x] Verify the dashboard HTML/script compiles and the new view is present in the Web integration response.

**Implementation notes:** the Dashboard reads at most 500 newest local samples; it is not a historical query UI and does not imply Fleet-wide aggregation. Samples without freshness TTL are shown as unknown rather than fresh. The original cursor API remains unchanged.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` and `npm run typecheck` passed; Web integration passed including dashboard inline JavaScript syntax, Metrics view HTML and latest-sample API coverage; full `npm test` passed (389 aggregated cases: 387 passed, 0 failed, 2 skipped); `git diff --check` passed.

### P13.4.8 — Federated metric sample aggregation

- [x] Fan out a filtered metric sample query to enabled authenticated peers through MCP without recursive federation.
- [x] Use an opaque vector cursor bound to both enabled-node topology and normalized filters; maintain independent per-node ID offsets.
- [x] Merge bounded per-node pages deterministically while preserving each node's local ID prefix to avoid cursor skips.
- [x] Validate remote response scope/node IDs and every sample against the canonical v1 registry before exposing it.
- [x] Report offline, invalid-telemetry, unsupported and failed peers explicitly as incomplete coverage; keep failed peer offsets unchanged for retry after recovery.
- [x] Expose the federated read path through Web and MCP while retaining existing local-only APIs.

**Implementation notes:** this is a read-only federation query; the existing local `/api/metrics` and MCP `list_metric_samples` semantics are unchanged. Remote peers are queried via authenticated MCP `list_metric_samples` only, so fan-out never recurses. The remote response identity is checked against the authenticated federation-info identity, while stable local peer aliases remain the vector-cursor keys. The initial `after_id` is applied consistently to every node. Every remote sample is checked against the canonical v1 registry and the requested name/subject/time filters; response page bounds, ascending IDs and next cursor are validated before merge. Cursor reuse after node topology or filter changes is rejected; any unavailable, invalid or disabled peer prevents `coverage.complete=true`, and failed peer offsets remain unchanged for recovery retry.

**Changed files:** `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/integration/remote-federation.test.ts`, `tests/integration/role-groups.test.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused `remote-federation`, `web`, and `role-groups` integration suites passed; full `npm test` passed (389 aggregated cases: 387 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added authenticated, bounded multi-node metric aggregation over Web and readonly MCP, with topology/filter-bound vector pagination, explicit partial-coverage reporting, strict peer/sample validation, and offline cursor recovery.

### P13.4 — Complete P12.4 unified metrics

- [x] Define shared metric contracts and units for task, Agent, workflow, Worker, tool, node, queue, backend and artifact dimensions.
- [x] Add bounded sampling and retention.
- [x] Report per-task model/tool usage only when directly attributable.
- [x] Add freshness, source and confidence metadata.
- [x] Align Web APIs and Dashboard displays.

**Acceptance:** consistent metric semantics across local and federated nodes; no unsupported cost or hardware attribution is fabricated.

### P13.5 — Complete P12.5 operations event center

- [x] Normalize operational and policy events.
- [x] Add deduplication, severity, ownership and incident lifecycle.
- [x] Link events to trace IDs, affected resources and supporting artifacts.
- [x] Add APIs and an operator view with filtering and bounded history.

**Acceptance:** operators can find, inspect, acknowledge and resolve incidents with evidence.

#### P13.5.1 — Canonical operations-event contract and normalization

- [x] Define a versioned `OperationsEventV1` contract with stable source-event identity, canonical event type, category, severity, producer source, occurrence time, primary/related resources, task/run identity and trace/correlation links.
- [x] Add strict runtime validation for IDs, timestamps, enumerations, bounded details and related-resource counts.
- [x] Add an explicit allowlist registry for existing task-event producers and deterministic severity projection for task status/outcome transitions.
- [x] Normalize only trusted structural metadata and allowlisted detail fields; never copy raw prompts, arbitrary payloads, paths or log text into the operator event projection.
- [x] Return no normalized event for unknown producer event types until they are explicitly registered.

**Implementation notes:** this increment defines the event contract and pure projection only. It does not yet add persistence, incident deduplication/lifecycle, policy-event producers, or operator APIs/UI; those remain subsequent P13.5 increments.

**Changed files:** `dispatcher/core/operations-events.ts`, `tests/unit/operations-events.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; `node --test dist/tests/unit/operations-events.test.js` passed (5 tests); full `npm test` passed (394 aggregated cases: 392 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Introduced the v1 operations-event contract, strict validator and allowlisted normalization registry for existing task lifecycle, worker, retry, approval, artifact and recovery events.

#### P13.5.2 — Bounded durable operations-event journal

- [x] Persist normalized events in SQLite with a unique stable `eventKey` and query indexes for time, severity, category, resource, run, node and trace.
- [x] Project registered `task_events` into the normalized journal in the same SQLite transaction as their source event.
- [x] Backfill the most recent bounded legacy task-event history once, skipping malformed and unregistered source events.
- [x] Enforce StateStore-option-configurable retention (90 days by default) and a hard maximum event count (100,000 by default), with O(1) trigger-maintained count.
- [x] Add validated local filters and bounded ascending ID-cursor pagination.

**Implementation notes:** event identity is deduplicated by source node plus source event ID. The normalized projection stores only the allowlisted contract; raw task-event payloads remain in their existing canonical journal and are not copied into the operations table. Retention and cap are enforced on startup, backfill and writes.

**Changed files:** `dispatcher/core/operations-events.ts`, `dispatcher/core/state-store.ts`, `tests/unit/operations-events.test.ts`, `tests/unit/state-store-operations-events.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused operations-event unit tests passed (10 tests); full `npm test` passed (399 aggregated cases: 397 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added SQLite-backed normalized event history, one-time bounded backfill, idempotent event insertion, indexed filters, ID cursors and hard retention/cap enforcement.

#### P13.5.3 — Non-task policy and security event producers

- [x] Allow normalized operations events without a task run ID while preserving stable local source identity.
- [x] Add a monotonic source-event sequence shared with task-event IDs, including forward migration from the P13.5.2 state schema.
- [x] Add a registered system-event constructor with allowlisted details and canonical policy/security/node/backend taxonomy.
- [x] Record dispatch-time `PolicyViolationError` events and preserve the original policy exception if event recording fails.
- [x] Record worker-execution policy violations with task/resource/trace linkage; classify SSRF blocks as critical security events.
- [x] Never persist exception messages, violation text, URLs or arbitrary caller payloads in policy/security event details.

**Implementation notes:** the policy producer covers dispatcher preflight and worker lifecycle catches. Node/backend event types are registered for subsequent producer integration; no synthetic health transitions are emitted by this increment.

**Changed files:** `dispatcher/core/operations-events.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/state-store-operations-events.test.ts`, `tests/integration/dispatcher.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused operations-event and Dispatcher integration suites passed; full `npm test` passed (400 aggregated cases: 398 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added run-independent operations-event identities and policy/security event recording at dispatch and worker enforcement boundaries.

#### P13.5.4 — Node federation health transition events

- [x] Add an optional, failure-isolated operations-event sink to `NodeFederationManager` and wire it to the local `StateStore` in Dispatcher.
- [x] Emit node unreachable/degraded/stale/recovered events only on initial non-ready observations or actual health-state transitions; repeated probes in the same state do not duplicate events.
- [x] Emit node enabled/disabled events only when persisted administrative state changes.
- [x] Include only node resource identity, stable reason codes and observation timestamps; never include remote URLs, tokens or raw probe errors.
- [x] Verify health transitions and administrative toggles at the manager boundary, and verify node unreachable/recovered events persist through Dispatcher federation flows.

**Implementation notes:** health events are emitted only when an explicit probe or configuration change occurs; this increment does not introduce a background polling loop. The event sink is best-effort and cannot change probe or node configuration outcomes.

**Changed files:** `dispatcher/core/operations-events.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/node-federation-health.test.ts`, `tests/integration/remote-federation.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused `node-federation-health` and `remote-federation` suites passed (12 tests); full `npm test` passed (400 aggregated cases: 398 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added transition-based node health and administrative enable/disable events to the normalized operations journal.

#### P13.5.5 — Backend availability transition events

- [x] Add indexed latest-event lookup by resource so backend state can be reconstructed after process restart.
- [x] Observe `BackendHealth` snapshots from `Dispatcher.getStatus` and emit only first-unavailable, healthy-to-unavailable and unavailable-to-recovered transitions.
- [x] Reuse the latest persisted backend event to suppress duplicate unavailable events and preserve recovery semantics across restart.
- [x] Store only backend resource identity and allowlisted driver code; omit base URLs, API keys, model names, latency and error text.
- [x] Verify down/down/up/up emits exactly unavailable/recovered and latest-event lookup returns the persisted final state.

**Implementation notes:** backend transitions are sampled when `getStatus` performs health checks; this increment does not introduce a separate polling loop. Event persistence is best-effort and failed writes leave the prior state eligible for retry.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/state-store-operations-events.test.ts`, `tests/integration/dispatcher.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused Dispatcher and StateStore operations-event suites passed; full `npm test` passed (400 aggregated cases: 398 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added persistent, transition-based backend availability and recovery events with restart-aware deduplication.

#### P13.5.6 — Incident deduplication and lifecycle

- [x] Add a versioned incident contract with open/acknowledged/resolved states, severity, stable dedupe key, resource/run/trace links and bounded evidence snapshots.
- [x] Convert selected task failure, validation, retry exhaustion, SSRF, node health and backend availability events into incidents; informational/admin events do not create incidents.
- [x] Deduplicate active incidents by resource/rule key, increment occurrence counts, escalate severity and retain the latest ten allowlisted evidence snapshots.
- [x] Auto-resolve task execution incidents on task success and node/backend health incidents on recovery; a later recurrence opens a new incident generation.
- [x] Add idempotent acknowledge and strict manual resolve operations with actor IDs and enumerated resolution codes.
- [x] Rebuild incident projections once from the durable operations-event journal when upgrading an existing database.
- [x] Add bounded incident filters and ID-cursor pagination.

**Implementation notes:** event-to-incident rules are explicit and conservative. Policy denials and administrative node toggles are not incidents by default; SSRF blocks are critical incidents. Evidence stores sanitized event snapshots rather than raw logs or exception text.

**Changed files:** `dispatcher/core/operations-incidents.ts`, `dispatcher/core/state-store.ts`, `tests/unit/operations-incidents.test.ts`, `tests/unit/state-store-operations-incidents.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused incident policy and StateStore lifecycle suites passed (8 tests); full `npm test` passed (408 aggregated cases: 406 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added deduplicated incident creation, severity escalation, evidence retention, automatic recovery, operator acknowledgement and resolution workflows.

#### P13.5.7 — Incident query and operator action APIs

- [x] Add local Web read-only `GET /api/incidents` and `GET /api/incidents/:id` with strict filters, pagination and 404/400 handling.
- [x] Add MCP list/detail/acknowledge/resolve tools with explicit input schemas and bounded filters.
- [x] Hide and hard-block acknowledge/resolve tools on read-only MCP endpoints.
- [x] Derive action actor IDs from trusted MCP gateway audit context; never accept actor identity from tool arguments.
- [x] Keep unauthenticated local Web API read-only; no HTTP mutation route is exposed without a proper web auth boundary.
- [x] Add end-to-end Web and MCP tests for query/detail, read-only blocking, actor identity and manual lifecycle actions.

**Implementation notes:** Remote MCP action identity comes from the gateway's verified bearer-token client ID. Local stdio actions use the explicit `local-operator` actor fallback. `/mcp/ro` omits mutation tools and rejects direct invocation. The local Web server exposes only read APIs.

**Changed files:** `dispatcher/web/server.ts`, `dispatcher/core/mcp-server.ts`, `tests/integration/operations-incidents-api.test.ts`, `tests/integration/role-groups.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused Web/MCP/role-group integration tests passed (5 tests); full `npm test` passed (410 aggregated cases: 408 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Exposed incident list/detail REST APIs and authenticated MCP incident acknowledgement/resolution tools with read-only enforcement.

#### P13.5.8 — Bilingual incident operator dashboard

- [x] Add an independent Incidents navigation item and responsive operator view with English/Chinese labels.
- [x] Add status/category/severity/resource filters and bounded 100-item ID-cursor pagination.
- [x] Show incident status, severity, resource, occurrence count, first/last seen, run/trace/correlation links and resolution metadata.
- [x] Show the bounded sanitized evidence timeline using safe DOM text APIs only; never interpolate incident values as HTML.
- [x] Keep the Web view read-only and direct state changes to the authenticated MCP acknowledge/resolve tools.
- [x] Add dashboard HTML and inline JavaScript syntax smoke assertions.

**Implementation notes:** the page uses only the local read-only incident REST endpoints. It does not expose unauthenticated acknowledge/resolve controls; authenticated operator actions remain on MCP.

**Changed files:** `dispatcher/web/ui.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused Web integration and dashboard inline-JavaScript smoke tests passed; full `npm test` passed (410 aggregated cases: 408 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added a bilingual, responsive incident dashboard with bounded filtering, evidence inspection and explicit read-only action guidance.

### P13.6 — Complete P12.6 guarded operations automation

- [x] **P13.6.1 — Diagnostic bundles:** local-node-only bundle generation with explicit field allowlisting, credential redaction, and a hard UTF-8 byte cap.

#### P13.6.1 — Local diagnostic bundle core

**Implementation notes:** Added versioned `DiagnosticBundleV1` generation on the local dispatcher. The bundle uses an explicit recursive field allowlist, credential-pattern redaction, depth/array/string bounds, and an exact final UTF-8 JSON byte count with deterministic trimming. Incident evidence and event details are deliberately excluded as arbitrary free-form payloads. Collection is local-node-only and uses bounded reads (up to 100 incidents per active status, 100 events, and 100 metric samples); node inventory is filtered to the local node. No diagnostic REST/MCP export endpoint is exposed in this item.

**Changed files:** `dispatcher/core/diagnostics.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/state-store.ts`, `tests/unit/diagnostics.test.ts`, `tests/integration/diagnostics.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused diagnostic unit/integration tests passed (6 tests); full `npm test` passed (416 aggregated cases: 414 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added bounded, redacted, local-only diagnostic bundles with strict field filtering and verifiable serialized-size limits.

- [x] **P13.6.2 — Typed recommendations:** model proposals with evidence references, risk, reversibility, expected impact, and bounded parameters.

#### P13.6.2 — Typed, advisory-only operation proposals

**Implementation notes:** Added versioned `OperationProposalV1` contracts and a strict validator. Existing scaling recommendations are mapped to typed action categories, bounded numeric parameters, allowlisted evidence facts/references, risk levels and rationale codes, reversibility metadata, and typed expected-impact fields. Proposals expire after five minutes, are capped at 100 per response, and always carry `executionAuthorization: none` plus `requiresApprovalBeforeExecution: true`. The scaling REST response adds a `proposals` array while preserving the legacy `recommendations` payload. No action execution or approval API was added.

**Changed files:** `dispatcher/core/operation-proposals.ts`, `dispatcher/web/server.ts`, `tests/unit/operation-proposals.test.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused proposal unit and Web integration tests passed (8 tests); full `npm test` passed (421 aggregated cases: 419 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added typed, validated, evidence-backed operation proposals to the scaling recommendation API without changing its existing recommendation fields or granting execution authority.

- [x] **P13.6.3 — Policy and approval gates:** evaluate proposals against policy and require explicit approval for high-impact or uncertain actions.

#### P13.6.3 — Policy evaluation and explicit approval

**Implementation notes:** Added policy version `1.0.0` with blocked/approval-required/eligible decisions, high-risk and uncertain-evidence reasons, expiry checks, reversibility checks, and SHA-256 fingerprints bound to exact proposal snapshots. StateStore now persists at most 500 proposals/approval records, invalidates approval when a proposal snapshot changes, and records approver identity, approval time, and policy version. MCP exposes read-only list/evaluate tools; the approval tool is visible only to authenticated, non-read-only remote MCP clients with a specific client identity (the shared `explicit` master token is not accepted). Approval requires the exact fingerprint and `confirm=true`; actor identity is derived only from trusted gateway context. Approval never executes an action and always returns `executionAllowed=false`.

**Changed files:** `dispatcher/core/operation-proposal-policy.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/unit/operation-proposal-policy.test.ts`, `tests/unit/state-store-operation-proposals.test.ts`, `tests/integration/operations-incidents-api.test.ts`, `tests/integration/role-groups.test.ts`, `tests/integration/web.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; focused policy/StateStore/MCP/Web tests and Role Groups MCP compatibility tests passed (17 focused tests); full `npm test` passed (430 aggregated cases: 428 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added versioned policy evaluation, exact-snapshot approval persistence, and authenticated MCP approval controls without any operation execution path.

- [x] **P13.6.4 — Safe runbooks:** start with read-only diagnostics and reversible low-risk actions, with preconditions and bounded execution.
  - [x] **P13.6.4.1 — Read-only runbook catalog and executor:** four fixed local diagnostic runbooks, strict output bounds, and explicit no-mutation preconditions.
  - [x] **P13.6.4.2 — Reversible low-risk actions:** introduce a narrowly scoped, approval-bound scheduler tuning runbook with fresh preconditions and bounded parameters.
  - [x] **P13.6.4.3 — Idempotency and rollback:** persist execution state, prevent duplicate application, and provide a verified rollback path.

#### P13.6.4.1 — Read-only runbook catalog and executor

**Implementation notes:** Added four fixed runbooks: `collect_local_diagnostics`, `inspect_scheduler_pressure`, `inspect_recent_operations`, and `inspect_metrics_window`. All use the sanitized local diagnostic bundle, require `scope=local_node`, expose only allowlisted sections, and enforce a 4 KiB–128 KiB final JSON UTF-8 output bound. MCP exposes list/run tools to read-only clients; no arbitrary command, path, task mutation, or configuration mutation is accepted.

**Changed files:** `dispatcher/core/operation-runbooks.ts`, `dispatcher/core/mcp-server.ts`, `tests/unit/operation-runbooks.test.ts`, `tests/integration/operations-incidents-api.test.ts`, `tests/integration/role-groups.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; read-only runbook unit tests, MCP runbook integration tests, and Role Groups MCP compatibility tests passed (10 focused tests); full `npm test` passed (434 aggregated cases: 432 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added a fixed, bounded, local-only read-only runbook catalog and MCP execution interface.

#### P13.6.4.2 — Reversible low-risk role concurrency runbook

**Implementation notes:** Added an operator-requested `set_role_concurrency_limit` proposal that is bound to a SHA-256 snapshot and can only raise one local role limit by exactly one (maximum 64). Preparation requires a fresh resource sample with `pressureLevel=normal`, an existing role queue, `active >= currentLimit`, and `queued > 0`. The proposal records the previous effective limit and previous runtime override for rollback. Execution requires trusted non-read-only remote MCP identity, an approved exact fingerprint, `confirm=true`, local-node match, and rechecked pressure/queue/override preconditions. Scheduler override changes only queued-job admission for that role; lowering a limit never preempts active jobs. The change is runtime-only and returns rollback metadata; durable execution ledger and verified rollback are completed in P13.6.4.3.

**Changed files:** `dispatcher/core/operation-proposals.ts`, `dispatcher/core/operation-runbooks.ts`, `dispatcher/core/scheduler.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/mcp-server.ts`, `tests/unit/operation-proposals.test.ts`, `tests/unit/operation-runbooks.test.ts`, `tests/unit/scheduler-fairness.test.ts`, `tests/unit/state-store-operation-proposals.test.ts`, `tests/integration/operations-incidents-api.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; proposal schema, runbook precondition/execution, scheduler override, StateStore source-group, and MCP approval/execution tests passed (28 focused tests); full `npm test` passed (441 aggregated cases: 439 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added approval-bound one-step role concurrency tuning with runtime-only override and explicit rollback metadata.

#### P13.6.4.3 — Persisted runbook execution ledger and verified rollback

**Implementation notes:** Added a bounded SQLite execution ledger with `pending`, `applied`, `failed`, and `rolled_back` states, unique by proposal ID plus fingerprint, retaining at most 500 records with no more than 50 pending intents; pruning removes only terminal records and never drops an in-flight intent. Execution writes a pending intent before the scheduler mutation, completes it only after the runtime override is applied, and returns the stored result on duplicate calls. Pending records reconcile only when the exact target override is present; interrupted-before-apply or conflicting state is marked failed and requires a fresh proposal. Applied records whose runtime-only override disappeared after restart are never silently replayed. Rollback restores and verifies the exact previous override, is idempotent, and can restore a previously non-null override after a restart. A read-only MCP query exposes the bounded local ledger.

**Changed files:** `dispatcher/core/state-store.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/operation-runbooks.ts`, `tests/unit/state-store-operation-proposals.test.ts`, `tests/unit/operation-runbooks.test.ts`, `tests/integration/operations-incidents-api.test.ts`, `tests/integration/role-groups.test.ts`, and this roadmap.

**Verification:** `npm run build` passed; `npm run typecheck` passed; execution ledger persistence, duplicate/recovery behavior, rollback, MCP permissions/lifecycle, and Role Groups compatibility tests passed (23 focused tests); full `npm test` passed (446 aggregated cases: 444 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added durable execution intent/completion state, crash-window reconciliation, idempotent rollback, and bounded read-only execution ledger query.

- [x] **P13.6.5 — Audit and rollback:** record proposal, policy decision, approver, execution result, and rollback/evidence where applicable.

#### P13.6.5 — Append-only operation audit evidence

**Implementation notes:** Extended the normalized operations-event registry with fixed proposal-prepared, policy-evaluated, proposal-approved, runbook-execution-started/applied/failed, and verified-rollback event types. Every event is correlated to the exact proposal ID and SHA-256 fingerprint; trusted approver/operator identity, policy version/decision, runbook/execution ID, bounded role-concurrency parameters, terminal status, enumerated error code, and rollback verification are captured where applicable. Producer details use an explicit field allowlist; arbitrary notes, prompts, credentials, private paths, request/response bodies, and tool arguments are excluded. Events are persisted in the existing bounded SQLite operations-event journal (existing 90-day / 100,000-event retention policy), not a parallel audit store. Added read-only MCP `list_operation_audit_events` with proposal-scoped resource filtering and bounded ID-cursor pagination (maximum 100 per call), available to read-only clients. The existing exact-fingerprint approval, trusted identity, explicit `confirm=true`, local-node and rollback verification gates remain unchanged.

**Changed files:** `dispatcher/core/operations-events.ts`, `dispatcher/core/mcp-server.ts`, `tests/unit/operations-events.test.ts`, `tests/unit/state-store-operations-events.test.ts`, `tests/integration/operations-incidents-api.test.ts`, `tests/integration/role-groups.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused OperationsEvent, StateStore event journal, MCP operations lifecycle, and Role Groups tests passed; full `npm test` passed (449 aggregated cases: 447 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added a proposal-scoped, append-only audit trail from policy evaluation through trusted approval and runbook execution to verified rollback, exposed through a bounded read-only MCP query.

**Acceptance:** no high-impact action executes without explicit authorization; every action is attributable and reviewable.

### P13.7 — Node Capability Schema and evidence model

**Goal:** establish one canonical, versioned capability model used by Agent routing, Workflow placement, Worker readiness and fleet scheduling. Capability describes what a node can currently execute; it does not grant authorization.

- [x] **P13.7.1 — Snapshot contract:** define the versioned `NodeCapabilitySnapshotV1` contract with node identity, schema version, producer/probe version, collection time, expiry/freshness, evidence source and per-capability verification state.
- [x] **P13.7.2 — Static and dynamic classes:** separate relatively static capabilities from dynamic observations. Static examples: OS, architecture, CPU model/count, installed runtimes, GPU devices, supported accelerator APIs, installed tools and versions, available Worker adapters, local model/backend declarations. Dynamic examples: available CPU/memory/GPU memory, queue/slot pressure, backend health, free storage, thermal/resource pressure and transient device availability.
- [x] **P13.7.3 — Namespaced typed keys and units:** use namespaced, typed capability keys and normalized units. Cover CPU/architecture, memory, GPU/accelerator, OS/runtime, model/backend, Worker/Role, executable/tool versions, storage, network policy, locality and trust-zone attributes.
- [x] **P13.7.4 — Evidence semantics:** represent evidence explicitly as `declared`, `probed`, `verified`, `unsupported` or `unknown`; include source, observed time and expiry. A declared capability must not be represented as runtime-verified.
- [x] **P13.7.5 — Requirement language:** define a query/requirement language with hard requirements and soft preferences. Hard requirements control eligibility; soft preferences rank only eligible candidates.
- [x] **P13.7.6 — Normalize existing sources:** reuse and normalize existing ResourceProfile, WorkerHealth, storage snapshots, backend health/model checks, tool discovery and federation metadata. Do not create a parallel resource inventory or duplicate probes without a clear gap.
- [x] **P13.7.7 — Bounded capability probes:** add bounded, low-impact capability probes. Probes must be side-effect-limited, timeout-bounded and safe for the KDK service account; do not execute arbitrary user code or reveal credentials, backend URLs, private paths or raw host configuration.
- [x] **P13.7.8 — Read-only APIs and MCP:** add read-only local and federated capability snapshot APIs/MCP queries. Whitelist fields, identify source node and freshness, and preserve backward compatibility with peers that do not yet publish the new schema.
- [x] **P13.7.9 — Fail closed on unknown evidence:** treat absent, malformed, stale, unverified or unreachable hard-capability evidence as `unknown`; do not silently interpret it as zero, healthy or eligible.
- [x] **P13.7.10 — Permission separation:** keep capability separate from permission: a GPU, tool, model or network capability does not grant an Agent permission to use it. Existing RoleRegistry, permission tiers, data policy and Sandbox enforcement remain authoritative.

**Implementation notes:** Kept the capability contract strictly limited to node inventory/observations; its top-level allowlist rejects `permission_tier`, `permissions`, `allowed_tools`, `data_policy`, `sandbox_profile` and `write_access`, while unregistered grant-like fact keys are rejected. Added regression coverage proving that fresh, positive GPU/tool/model/network evidence can make a node capability-eligible but cannot elevate `PermissionTier`, bypass the role's `tools` allowlist, bypass command-level deploy escalation, relax `local_only` backend policy, or replace the role-owned Sandbox profile. Existing enforcement remains authoritative: dispatch admission checks the role tool allowlist and permission tier; deterministic tool execution re-checks permission; MCP tool bindings/network policy are resolved from the role configuration; backend and MCP routing enforce DataPolicy; dispatcher passes the role's Sandbox profile to the worker. No permission grant fields or new authorization paths were added to capability snapshots.

**Changed files:** `tests/unit/node-capability-authorization-boundary.test.ts`, `scripts/run-tests.mjs`, and this roadmap.

**Verification:** focused authorization-boundary tests passed (7/7); `npm run typecheck` passed; `npm test` passed (exit code 0) after compiling the new test file; `git diff --check` passed. The new regression test is also included in the explicit `--security` test allowlist.

**Changelog:** Locked the separation between node execution capability and role authorization with tests at the schema, dispatch admission, execution, DataPolicy and Sandbox boundaries.
- [x] **P13.7.11 — Deterministic matching:** add deterministic matching and explainability: eligible nodes, rejected candidates, hard requirement failures, unknown evidence, soft preference score and final selection reasons.

**Implementation notes:** Added `evaluateNodeCapabilitySoftPreferences` as a separate advisory score projection; unknown, absent, stale or insufficiently evidenced soft facts are explicitly reported and earn no weight. Added the pure `matchNodeCapabilityCandidates` function with a maximum of 100 candidates, strict candidate/requirement validation, duplicate-ID rejection, snapshot-to-candidate node identity binding, and fail-closed handling for unavailable, malformed or mismatched snapshots. Hard requirements alone determine eligibility. Eligible nodes are ranked by exact integer matched weight (not rounded display score), with a deterministic codepoint `nodeId` tie-break. Each result includes eligible/rejected state, rank, hard failures, unknown evidence, soft-preference detail and score; the final selection includes an explicit reason. Rejected candidates remain rejected even when their advisory soft score is higher than an eligible node's score.

**Runtime interface:** Added `previewNodeCapabilityMatch`, a read-only Dispatcher placement preview that evaluates the local snapshot and at most 25 configured peers, preserving per-node availability and federation coverage. Exposed it as REST `POST /api/capabilities/match` and read-only MCP `match_node_capability_candidates`. The endpoint returns recommendations only: it does not dispatch, persist a placement decision, alter authorization or grant tools. It is available to Agent/Workflow orchestrators as a query primitive; actual task dispatch remains on existing routing and permission paths.

**Changed files:** `dispatcher/core/node-capability-requirements.ts`, `dispatcher/core/node-capability-matching.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/unit/node-capability-matching.test.ts`, `tests/integration/node-capability-query-api.test.ts`, `tests/integration/role-groups.test.ts`, `scripts/run-tests.mjs`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused deterministic matching tests passed (9/9); REST/MCP capability-query integration and role-groups tests passed (7/7); full `npm test` passed (exit code 0); `npm run test:security` passed after the capability security coverage consolidation (44 allowlisted files); `git diff --check` passed. The matching test is included in both the full recursive suite and explicit security allowlist.

**Changelog:** Added bounded deterministic node candidate eligibility/ranking with explainable hard failures, unknown evidence, weighted soft preferences and stable final selection reasons, exposed through a read-only placement preview API/MCP tool.
- [x] **P13.7.12 — Compatibility and security tests:** add schema compatibility, freshness, malformed telemetry, legacy peer, platform-specific probe and security regression tests across available nodes. Windows-specific evidence remains blocked until a Windows test node is available.

**Implementation notes:** Consolidated the P13.7 regression surface into the explicit, fail-closed security test allowlist. Coverage now includes strict V1 schema/key/unit/TTL validation; static versus dynamic freshness; hard/soft requirement validation; absent, stale, malformed and under-evidenced telemetry; normalized local and federated sources; legacy federation-info fallback; remote evidence downgrade and configured trust-zone enforcement; native peer snapshot identity mismatch and oversized federation responses; bounded Linux-available runtime/GPU/accelerator probe behavior including timeout, nonzero exit, output limits, allowlist, concurrency and secret-redaction cases; deterministic matching and authorization separation; and REST/MCP read-only query behavior. Tests run on the currently available local Linux node. Windows-specific probe/runtime evidence is intentionally not claimed because no Windows test node is available; that platform gap remains tracked under deferred P13.1 and is not waived.

**Changed files:** `scripts/run-tests.mjs` and this roadmap. The allowlist adds the existing capability schema, requirement, source, probe, query, hard-requirement, federation-health and REST/MCP integration test files; their implementation remains in the original P13.7 task commits/files rather than being duplicated here.

**Verification:** `npm run typecheck` passed; `npm run build` passed; all P13.7 capability/federation test files are selected by the full recursive suite; the same compatibility and security cases are selected by `npm run test:security`; `npm test` passed (exit code 0); `npm run test:security` passed with 44 allowlisted files (exit code 0); `git diff --check` passed. Windows remains explicitly untested/deferred.

**Changelog:** Promoted the complete P13.7 capability compatibility/freshness/federation/probe regression matrix into the explicit security gate for currently available platforms, while preserving the Windows deferral.



#### P13.7.1 — Versioned NodeCapabilitySnapshot contract

**Implementation notes:** Added a standalone `NodeCapabilitySnapshotV1` contract with a fixed schema version, node ID/trust zone, KestrelDock producer version and probe version, UTC collection/expiry timestamps, and a bounded freshness TTL. Each namespaced capability fact carries an optional typed scalar/string-list value, normalized unit, and evidence state/source/observedAt/expiresAt/reasonCode. The validator rejects unknown fields, malformed IDs/versions/timestamps, duplicate or unnamespaced keys, mismatched expiry windows, numeric facts without units, values attached to `unknown`/`unsupported` evidence, and unsafe URL/credential/path-like strings. Snapshot size is bounded to 512 facts, string values to 256 characters, lists to 32 entries, and TTL to 1 second–24 hours. `isNodeCapabilitySnapshotFresh` distinguishes structural validity from current freshness and fails closed for future-collected or expired snapshots. This task only establishes the contract and validation layer; no collectors, probes, routing, placement, or permission changes are introduced.

**Changed files:** `dispatcher/core/node-capabilities.ts`, `tests/unit/node-capabilities.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused NodeCapabilitySnapshot contract tests passed (7 tests); full `npm test` passed (456 aggregated cases: 454 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added a versioned, freshness-aware and bounded node capability snapshot contract with explicit evidence semantics and fail-closed runtime validation.

#### P13.7.2 — Static inventory and dynamic observation separation

**Implementation notes:** Added required `temporalClass: static | dynamic` to each capability fact. Static inventory facts can use up to the snapshot envelope maximum freshness (24 hours); dynamic observations have an independent maximum freshness of 5 minutes. The snapshot envelope and each fact are checked independently through `isNodeCapabilitySnapshotFresh` and `isNodeCapabilityFactFresh`: an expired queue-pressure, backend-health or free-memory observation no longer invalidates still-fresh static CPU/platform/runtime inventory, while consumers must reject the specific expired dynamic fact they intend to use. Both classes continue to carry evidence state/source/observation/expiry, and the validator rejects missing or invalid temporal classes and dynamic TTL overrun. Existing `NodeResourceProfile` and `NodeWorkerHealthProfile` were reviewed to align the distinction: platform/architecture, CPU model/core count, memory capacity, GPU presence and runtime/adapter declarations are static; load, free memory/storage, backend readiness/latency, worker slots/queues and role readiness are dynamic. This task adds classification semantics only; it does not create a duplicate resource inventory or add new probes.

**Changed files:** `dispatcher/core/node-capabilities.ts`, `tests/unit/node-capabilities.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused NodeCapabilitySnapshot tests passed (9 tests); full `npm test` passed (458 aggregated cases: 456 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Distinguished slow-changing node inventory from short-lived runtime observations, with separate TTL enforcement and per-fact freshness checks.

#### P13.7.3 — Namespaced typed capability keys and normalized units

**Implementation notes:** Added a closed capability-key registry with typed definitions (`string`, `number`, `boolean`, `string_list`), required canonical units, and required temporal class for every registered key. The registry covers platform/architecture, CPU, memory, GPU device/vendor, accelerator APIs, OS runtimes, model/backend declarations and health, Worker adapters/roles/slots/queues, executable/tool availability and versions, storage capacity/availability, network policy/reachability, locality, trust zone, and system pressure/temperature. Numeric facts require their exact dimension (`bytes`, `cores`, `count`, `percent`, `milliseconds`, `load_average`, `celsius`, etc.); non-numeric facts use `none`. Validation rejects unregistered keys, type/unit/class mismatches, and missing units. Registry lookup returns an immutable copy so consumers cannot mutate validation semantics. Existing bounds and evidence validation remain in force.

**Changed files:** `dispatcher/core/node-capabilities.ts`, `tests/unit/node-capabilities.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused NodeCapabilitySnapshot tests passed (11 tests); full `npm test` passed (457 aggregated cases: 455 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added a closed namespaced capability-key registry with fixed types, units and temporal classes across the required node capability domains.

#### P13.7.4 — Evidence source and verification-state semantics

**Implementation notes:** Added strict state/source provenance rules. `declared` evidence is accepted only from `configuration` or `federation_claim`; `probed` only from live node/worker/backend/tool/scheduler/storage sources; `verified` only from `verification_probe`; `unsupported` only from active probe sources; and `unknown` can be emitted by any registered source, including an older/unreachable federation peer. `unknown` and `unsupported` require a bounded machine-readable `reasonCode`. These constraints preserve the distinction between a configured/advertised capability and one observed or independently verified at runtime; timestamps and per-fact expiry remain mandatory.

**Changed files:** `dispatcher/core/node-capabilities.ts`, `tests/unit/node-capabilities.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused NodeCapabilitySnapshot tests passed (12 tests); full `npm test` passed (458 aggregated cases: 456 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Enforced evidence provenance and reason codes so declared node claims cannot be promoted to runtime-verified capability.


#### P13.7.5 — Hard requirement and soft preference query language

**Implementation notes:** Added versioned `NodeCapabilityRequirementSetV1` with separate bounded `hardRequirements` and `softPreferences` arrays (maximum 32 each). Conditions reference only registered capability keys and carry the exact canonical unit, an explicit minimum evidence state (`declared`, `probed` or `verified`), and optional maximum evidence age. Typed operators are `exists`, `equals`, `not_equals`, `greater_than_or_equal`, `less_than_or_equal`, `contains`, and `includes`; validation constrains each operator/value to the registered key value type. `exists` is the only operator that omits a value. Dynamic max-age cannot exceed five minutes; static max-age cannot exceed 24 hours. Soft preferences require an integer weight from 1–100. All values reuse the capability snapshot safe-value bounds, and unknown keys/fields or mismatched units are rejected. The contract deliberately does not perform candidate matching or ranking: hard requirements define future eligibility, while soft preferences remain ranking-only inputs for P13.7.11.

**Changed files:** `dispatcher/core/node-capability-requirements.ts`, `dispatcher/core/node-capabilities.ts`, `tests/unit/node-capability-requirements.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused requirement-contract tests passed (10/10); full `npm test` passed: 12/12 test-runner regression tests and all 68 compiled test files selected/executed successfully (exit code 0); `git diff --check` passed.

**Changelog:** Added a typed hard/soft node-capability requirement language with bounded comparisons, evidence thresholds, freshness limits and weighted preferences.

#### P13.7.6 — Normalize existing node capability sources

**Implementation notes:** Added `buildNodeCapabilitySnapshotFromSources` as a pure adapter over existing local `NodeResourceProfile`, `NodeWorkerHealthProfile`, storage snapshot, backend health/model-check and MCP `listServers` cached-tool data. It also accepts existing `NodeFederationInfo`/peer metadata for remote snapshots. The adapter does not start probes or create a parallel resource inventory. Local values preserve their originating evidence source (`node_probe`, `worker_health`, `scheduler`, `storage_probe`, `backend_health`, `tool_discovery`); remote peer values are always downgraded to `declared`/`federation_claim`. Existing profile freshness TTL is retained for dynamic resource facts and capped by the canonical five-minute limit; static facts use the 24-hour envelope. Storage snapshots retain their actual capture time, so older dynamic capacity observations become stale instead of being refreshed at normalization time. Direct backend health can supersede summary health by deterministic source priority. MCP discovery only publishes safe server/tool identifiers and availability; descriptions, input schemas, URLs and environment data are omitted. Hostnames, GPU hint free text, filesystem roots, backend URLs/errors and raw configuration are not copied. Missing, malformed or timestamp-invalid source values become `unknown` with reason codes, never zero; no tool version is invented when the discovery source does not provide one. Output facts are sorted by capability key and pass canonical snapshot validation before return.

**Changed files:** `dispatcher/core/node-capability-sources.ts`, `tests/unit/node-capability-sources.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused source-adapter tests passed (6/6); full `npm test` passed (exit code 0), including 12/12 test-runner regression tests and all 69 compiled test files selected/executed; the full runner selection explicitly included `node-capability-sources.test.js`; `git diff --check` passed.

**Changelog:** Added a secret-safe normalization layer over existing local telemetry, tool discovery and remote federation claims without introducing duplicate probes.

#### P13.7.7 — Fixed allowlisted bounded capability probes

**Implementation notes:** Added `runNodeCapabilityProbes` with a closed six-command registry: Python runtime version, Git version, NVIDIA device inventory, CUDA toolkit version, OpenCL platform presence, and SYCL device presence. Node.js runtime version is read from `process.versions` without spawning a child process. No caller-supplied command, path, argument list, shell fragment, or environment map is accepted. Child processes use `execFile` with `shell:false`, a fixed minimal `PATH`/locale, a one-second per-command timeout and 4 KiB output limit; runs select at most six unique probe IDs and execute no more than two child processes concurrently. Output parsers emit only validated semantic versions, bounded GPU device names/memory, and boolean accelerator API presence; raw stdout/stderr, error messages, URLs, paths, and environment values are never returned. Probe-not-installed, timeout, nonzero exit, output overflow, and unrecognized output map to machine reason codes and `unknown`. Missing optional commands are not interpreted as `unsupported`; negative evidence is emitted only for explicit recognized “no device/platform” responses. NVIDIA enumeration is bounded to eight devices. All normalized facts use `node_probe` provenance and are validated against the canonical snapshot schema before return. Probes are callable explicitly and are not automatically executed during dispatch or on every request.

**Changed files:** `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-probes.ts`, `tests/unit/node-capability-probes.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused probe tests passed (8/8); full `npm test` passed (exit code 0), including 12/12 test-runner regression tests and all 70 compiled test files selected/executed; the full runner selection explicitly included `node-capability-probes.test.js`; `git diff --check` passed.

**Changelog:** Added a deterministic, bounded, secret-safe fixed capability probe registry with strict process execution controls and normalized evidence output.

#### P13.7.8 — Read-only local and federated capability snapshot APIs/MCP

**Implementation notes:** Added the bounded `NodeCapabilitySnapshotQueryV1` response contract with source node ID/mode, availability, protocol compatibility (`native_v1`, `legacy_federation_info`, `invalid_snapshot_legacy_fallback`, `unavailable`), checked time, and a freshness summary (fresh/partial/stale/unknown plus per-fact counts). Local queries build the snapshot from the existing `getStatus` source views; `getStatus({ recordObservations: false })` avoids writing health-transition events or metric samples as a side effect of a capability read. Added Web GET `/api/capabilities/snapshot` (local by default, optional configured `node_id`) and GET `/api/capabilities/federated` (maximum 25 peers). Added read-only MCP tools `get_node_capability_snapshot` and `list_federated_node_capability_snapshots`; both are visible to read-only MCP clients.

**Federation compatibility and trust:** New peers publish an optional `capability_snapshot` field in the existing `/federation/info` response, avoiding a second connection protocol. The receiver validates the full V1 schema and exact configured source-node ID, strips malformed/misbound snapshots, and reports an explicit invalid-snapshot legacy fallback status. Remote `probed`/`verified` facts are downgraded to `declared`/`federation_claim`; remote `unknown`/`unsupported` evidence remains `unknown`/`federation_peer`. The receiving node's configured trust zone overrides the peer self-claim in both snapshot metadata and the `node.trust_zone` fact. Peers without the optional field fall back to the existing `NodeFederationInfo` device/resource/worker/backend/role claims; absent fields remain absent/unknown rather than being invented. Unreachable peers are represented in coverage with bounded reason codes and no snapshot. The existing authenticated federation probe path, timeout and peer cache are reused. Federation info responses are read with a streaming 512 KiB cap; peer listing is limited to 25 nodes with concurrency capped at five. Responses contain only canonical allowlisted snapshot fields and never expose peer URLs, credentials, hostnames, arbitrary GPU hints, filesystem roots, or tool schemas/descriptions.

**Changed files:** `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-query.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/core/types.ts`, `dispatcher/web/server.ts`, `tests/integration/node-capability-query-api.test.ts`, `tests/integration/role-groups.test.ts`, `tests/unit/node-capability-query.test.ts`, `tests/unit/node-federation-health.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused query contract tests passed (7/7); REST/MCP end-to-end integration tests passed (4/4); full `npm test` passed (exit code 0), including 12/12 test-runner regression tests and all 72 compiled test files selected/executed; both new query test files were explicitly confirmed in the full selection; `git diff --check` passed.

**Changelog:** Exposed source-attributed, freshness-aware local and federated capability snapshot queries over Web REST and read-only MCP, with native schema validation, trust-zone enforcement, and legacy-peer fallback.

#### P13.7.9 — Fail-closed hard capability evidence evaluation

**Implementation notes:** Added `evaluateNodeCapabilityHardRequirements` as the shared eligibility primitive over `NodeCapabilityRequirementSetV1` and a V1 snapshot. Each hard requirement returns one of three explicit states: `satisfied`, `unsatisfied`, or `unknown`. Eligibility is true only when every hard requirement is `satisfied`. Missing facts, malformed/absent snapshots, expired envelopes or facts, future observations, unknown/unsupported evidence, evidence below the condition's explicit minimum level, and `maxAgeMs` overruns return `unknown` and fail closed. A valid, fresh fact whose comparison evaluates false returns `unsatisfied` and also blocks eligibility. Comparisons are constrained to the registered value type/operator; array equality is deterministic. Legitimate numeric zero remains a valid observed value, while missing values never get zero-filled. Invalid requirement sets and invalid/out-of-range evaluation times return an invalid, ineligible result. Soft preferences are intentionally ignored by this evaluator and cannot make an ineligible node eligible or veto hard eligibility; their scoring is deferred to P13.7.11. This step provides the fail-closed primitive without yet wiring deterministic candidate ranking/placement into dispatch.

**Changed files:** `dispatcher/core/node-capability-requirements.ts`, `tests/unit/node-capability-hard-requirements.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; focused hard-requirement evaluation tests passed (10/10); full `npm test` passed (exit code 0), including 12/12 test-runner regression tests and all 73 compiled test files selected/executed; the full selection explicitly included `node-capability-hard-requirements.test.js`; `git diff --check` passed.

**Changelog:** Added fail-closed tri-state hard-capability evaluation with strict evidence freshness/level checks and explicit separation between missing evidence and measured zero values.

**Acceptance:** Agent routing, Workflow validation/placement and node scheduling consume the same typed, versioned capability snapshot; every hard match is backed by fresh evidence; unknown requirements fail closed; node claims cannot expand permissions; remote capability responses are bounded and secret-safe.

### P13.8 — Generic Node Deployment Platform (mandatory P14 prerequisite)

**Status:** Complete (platform & automated security/integration gates) — 2026-12-20. All P13.8.1–P13.8.8 contracts, drivers, DeploymentCore lifecycle, standard platform adapters, generic legacy migration manager, tenant-scoped custom deployment strategies, per-node lock/rollout controller, dynamic registry CLI resolution, and security regression suites are implemented and verified. Note: Prototype G (live rollout to the four remote VPS hosts) is intentionally NOT executed automatically here and remains an explicit operator action under Roadmap Rule 8; `mac-m5` remains explicitly excluded (`purpose: development`, `deploy_enabled: false`). This closes the P13.8 platform gate alongside P13.9 so P14 is ready to start.

**Goal:** provide one generic, secure deployment platform for any internal or customer node registered with KestrelDock Hub and explicitly authorized for deployment. Deployment is a platform capability, not a fixed-fleet utility or a four-host allowlist.

**Core principles:**
- `Registered`, `Connected` and `Deployable` are separate states. Registration, connectivity, node capability evidence or trust-zone membership never grants deployment permission by itself.
- Resolve node identity from the existing Hub node registry/federation data and attach a separate versioned `DeploymentProfile`; do not create a duplicate node/resource registry.
- A DeploymentProfile records owner/tenant, `deploy_enabled`, node purpose, OS/architecture/runtime, adapter, service/install metadata, release channel and secret references. Credentials/private keys are stored only in protected secret storage; profiles, manifests and audit logs contain references, never secret values.
- Remove `NODE_IDS`/`targets()` and compiled host/service mappings as core architecture. Current four VPS entries become compatibility registration/profile data during migration, not code-level deployment limits.
- Capability determines technical compatibility; authorization policy independently determines whether deployment is allowed. Fail closed for unknown, stale, unsupported or unauthorized evidence.
- mac-m5 remains a development node with `deploy_enabled=false` and purpose `development`; do not upgrade it through kdk-hub. A generic macOS adapter may support other authorized macOS customer nodes but does not opt mac-m5 into deployment.

#### Interim v0.4.11 restricted-deployer prototype baseline (not overall acceptance)

The following records the current transitional implementation for Shanghai, Nanjing, Tokyo and Google Linux VPS only. It is a prototype baseline, not the target architecture; completing these items does not complete generic P13.8.
- [x] **Prototype A — Restricted role contract:** bounded `ops/deployer` role, local-only policy, no arbitrary shell and fixed tool allowlist.
- [x] **Prototype B — Fixed node/SSH trust configuration:** current four VPS host identities and strict host-key checks; this is compatibility data to be migrated, not the future node registry.
- [x] **Prototype C — Safe operations tools:** bounded inventory, preflight, Google migration and confirmed release deployment.
- [x] **Prototype D — Release pipeline:** immutable Linux artifact, manifest verification, preflight, atomic switch and health/rollback support.
- [x] **Prototype E — Google legacy-layout migration profile:** preserves running service during migration planning/apply and backs up its unit.
- [x] **Prototype F — Prototype regression/runtime closeout:** verify role default-off/Hub-only enablement and bounded inventory/preflight behavior (covered in `ops-deployment-runtime.test.ts` and `deployment-platform-p13-8.test.ts`).
- [ ] **Prototype G — Current four-VPS deployment closeout:** live multi-VPS rollout verification remains an explicit operator-authorized action (never executed automatically during code verification per Rule 8).
- [x] **Prototype H — Explicit node scope:** `mac-m5` remains excluded from Hub upgrade (`purpose: development`, `deploy_enabled: false`) in both `~/.kestreldock/deployment-profiles.yaml` and adapter/CLI guards; Hub self-update remains separate from remote fleet rollout.

#### P13.8.1 — Node enrollment and DeploymentProfile authorization
- [x] Define versioned DeploymentProfile bound to an existing registered node; include owner/tenant, `deploy_enabled`, purpose, adapter, channel and protected secret references.
- [x] Add separate versioned YAML profile persistence with strict schema validation, restrictive permissions, atomic replacement and dynamic resolution against the caller-supplied current Hub registry; no duplicated resource inventory or fixed node-ID allowlist.
- [x] Wire Registered/Connected/Deployable evaluation into the current runtime deployment control path; preflight, release and migration staging require explicit authorization before remote scripts/SCP, with fresh online evidence and trusted owner/tenant scope.
**Implementation progress (2026-12-20):** `DeploymentProfileStore` persists profiles independently of `nodes.yaml`, serializes concurrent in-process writes, uses a `0700` parent directory and `0600` temporary/final files, fsyncs file and directory around atomic rename, rejects unregistered profile writes and fails closed on orphaned profiles. `assertDeploymentTargetsEligibleV1` resolves each target against the current `NodeFederationManager.listNodes()` snapshot, rejects missing/invalid profiles, disabled/read-only nodes, `deploy_enabled=false` and owner/tenant mismatches before probing; only authorized targets receive a forced fresh connectivity probe, and stale/offline evidence fails closed. The trusted tenant ID flows from Gateway `auditContext` through task lifecycle and retries; caller `tool_args` cannot select an owner. Runtime gates now protect `ops_deploy_preflight`, `ops_deploy_release` and `ops_node_migrate_layout` before remote script execution or SCP staging; missing authorization context is denied. Tests cover store persistence/reload, orphan rejection, cross-instance concurrent writes, permissions, mac-m5 disabled-without-probe, owner/tenant denial-before-probe, fresh/offline/stale connectivity and all three ops entry points failing before remote work. Focused profile/module-boundary suite: 16/16 passed; full `npm test`: 448 total, 446 passed, 2 platform-specific skips, 0 failed; `npm run typecheck` and `npm run build` passed. The Hub's local `~/.kestreldock/deployment-profiles.yaml` contains only the registered `mac-m5` development profile (`deploy_enabled=false`, no secret refs); `nodes.yaml` remains unchanged. Existing four legacy VPS do not yet have explicitly authorized DeploymentProfiles, so deploy/preflight/migration calls to them now fail closed until those profiles are deliberately enrolled. No remote node was contacted and no deployment was run.

**Acceptance:** any newly registered, compatible and explicitly authorized node can be added without code changes; merely connected, unregistered, unauthorized or `deploy_enabled=false` nodes fail closed; credentials never appear in profile/manifest/log.

**P13.8.1 implementation progress:** Added `dispatcher/core/deployment-profile.ts` with a strict versioned DeploymentProfile and file schema bound to node IDs, platform/tenant ownership, explicit `deploy_enabled`, development purpose, platform/runtime/adapter, service/install metadata, release channel and protected secret references. `evaluateDeploymentEligibilityV1` separates registration, administrative enablement, read-only state, fresh connectivity, explicit deployment authorization and owner/Tenant scope; unknown or stale connection state fails closed. Unit coverage includes an explicit `mac-m5` development profile with `deploy_enabled=false`, which is valid metadata but never deployable. The Hub's separate `~/.kestreldock/deployment-profiles.yaml` now persists the `mac-m5` development profile with `deploy_enabled=false`; `nodes.yaml` remains unchanged. The profile store dynamically validates against the local Hub registry snapshot. The current ops deployer runtime gate is now wired for preflight, release and migration staging; generic transport abstraction and replacement of the fixed Linux target mapping remain open. No remote node was contacted.

#### P13.8.2 — Transport/provider abstraction
- [x] Define a typed DeploymentTransportProvider contract with bounded deployment operations and KDK Agent/control-channel plus SSH provider implementations behind injected drivers.
- [x] Require Hub-sourced transport bindings to match the DeploymentProfile node; require deploy_enabled and SSH host-key/identity secret references before provider selection.
- [x] Resolve SSH host-key and identity references only through a callback-scoped secret resolver; sanitize lower-level transport failures so credential material cannot leak through errors.
- [x] Resolve transport bindings only from explicit Hub-administered nodes.yaml deployment_transport metadata; generic federation URL/token are never interpreted as deployment endpoints. Resolver requires exact node/profile match and rejects disabled/read-only nodes or missing transport declaration.
- [x] Integrate registry-resolved provider selection into the authorized ops deployment path. The owner/tenant + deploy_enabled + fresh-online gate runs before transport binding resolution or provider invocation; the production dispatcher explicitly injects an empty provider list and therefore remains fail-closed until a production driver is approved.
- [x] Remove the fixed NODE_IDS/targets() deployment mapping and all SSH/SCP/subprocess deployment paths. Node IDs and endpoints come only from the Hub registry; caller-supplied hostnames/endpoints/SCP targets are ignored. Legacy layout migration is explicitly unsupported until a typed migration operation is designed.
**P13.8.2 implementation progress:** Added an optional, strict deployment_transport discriminated union to Hub ComputeNodeConfig/nodes.yaml for explicit ssh (host/port/username) or kdk_agent (control-channel ID) declarations. NodeFederationManager validates, persists and reloads this metadata; legacy node records remain compatible and have no deployment transport by default. resolveTrustedDeploymentTransportBinding resolves only this explicit registry metadata, requires an exact node/profile match, and fails closed for disabled/read-only nodes or missing transport configuration; it deliberately ignores generic federation URL/token. Added registry persistence/schema rejection tests and resolver tests. Runtime ops wiring now uses prepareAuthorizedDeploymentTargets: it runs assertDeploymentTargetsEligibleV1 first, then reads the DeploymentProfile from the same Hub registry snapshot, resolves the explicit Hub deployment_transport binding, and selects only an injected provider. Preflight calls the typed preflight operation; release executes stage_release -> activate_release -> health_check and requires healthy evidence matching the manifest gitCommit, with rollback attempted after any stage attempt fails. Artifact resolution now verifies a clean/deployable manifest, exact Linux x64 target, manifest SHA-256 and artifact SHA-256 before transport use. The old hard-coded NODE_IDS/targets SSH mapping and all subprocess/SSH/SCP calls were removed from this adapter; node inventory is now registry metadata only and does not probe remote hosts. Legacy migration fails closed because the typed operation contract does not yet include migration. Added FakeProvider runtime tests for gate ordering, missing binding/provider, caller endpoint injection, preflight, release lifecycle, rollback and migration fail-closed. Production dispatcher currently injects providers: [] (no real driver, secret resolver or Agent channel is enabled), so deployment remains unavailable in production by design. P13.8.2 is not complete until an audited production provider/secret wiring and transport-level integration tests are approved. Added dispatcher/core/deployment-transport.ts with a typed transport operation union, provider contract, KDK Agent channel provider, SSH provider, trusted-binding validation and callback-scoped secret-reference resolver contract. SSH endpoints are constrained to IP/DNS host syntax, valid ports and bounded usernames before the driver is invoked. Provider drivers are injected interfaces only: no real SSH, SCP, KDK Agent channel or remote node was contacted. Added unit coverage for provider selection, disabled deployment, node mismatch, untrusted bindings, missing SSH references, credential-safe error handling, KDK Agent dispatch and malformed endpoint rejection. This is the provider-contract milestone; registry binding resolution and runtime ops integration remain open.
**P13.8.2 completion notes (2026-12-20):** Added audited production transport/secret implementations in `dispatcher/core/deployment-drivers.ts`: `DefaultDeploymentSecretResolver` (callback-scoped secret resolution supporting `env`, `keychain`, and `vault` references with strict prefix/path sanitization and fail-closed defaults), `SubprocessSshDeploymentDriver` (non-shell `execFile` SSH/SCP with `StrictHostKeyChecking=yes`, `BatchMode=yes`, `IdentitiesOnly=yes`, ephemeral `0600` key/known_hosts material cleaned unconditionally in `finally`, and credential-safe error sanitization), and `FederationKdkAgentDeploymentChannel` (authenticated typed control-channel dispatch over HTTPS/HTTP federation endpoints without shell execution). `Dispatcher` accepts injected `deploymentProviders` and supports opt-in `KESTRELDOCK_ENABLE_SSH_DEPLOY=1` while keeping the default `providers: []` fail-closed.
**Acceptance:** same Deployment Core can operate over authorized providers; unknown/untrusted endpoints and transports fail before staging.

#### P13.8.3 — Deployment Core lifecycle
- [x] Implement common lifecycle: resolve authorized target → preflight → prepare/stage → verify immutable Release + manifest/checksum → install → atomic switch → restart → exact health/version/commit check → rollback → audit.
- [x] Require automatic rollback on every post-switch health/version/commit failure and record secret-safe evidence.
**Implementation notes (2026-12-20):** Added `dispatcher/core/deployment-core.ts` (`DeploymentCore`) enforcing per-node locking, adapter selection, `preflight` → `stage_release` → `activate_release` → exact `gitCommit` `health_check`, mandatory automatic `rollback_release` with restored-service verification on any post-stage/activation/health failure, and secret-safe `DeploymentAuditRecord` emission. Wired `dispatcher/adapters/ops-deployment-tools.ts` onto `DeploymentCore`.
**Acceptance:** every platform and strategy follows the same lifecycle; failed activation restores the previous release and verifies the restored service; audit evidence is complete and secret-safe.

#### P13.8.4 — Standard platform adapters
- [x] Implement reusable adapters by platform/service manager, initially Linux systemd and macOS launchd/LaunchAgent, plus Container Runtime where applicable.
- [x] Choose adapters from verified platform/runtime capability, never hard-coded hostnames.
- [x] Keep mac-m5 explicitly `deploy_enabled=false` / development purpose; generic macOS support must not make it a Hub upgrade target.
**Implementation notes (2026-12-20):** Added `dispatcher/core/deployment-adapters.ts` with `LinuxSystemdDeploymentAdapter`, `MacosLaunchdDeploymentAdapter`, and `ContainerRuntimeDeploymentAdapter`, selected strictly via `selectDeploymentPlatformAdapter()` from profile OS/architecture/service-manager/adapter capability evidence (never hostname). Nodes with `purpose: development` or `deploy_enabled: false` (including `mac-m5`) fail closed even when `adapter: macos_launchd` is configured.
**Acceptance:** any authorized compatible registered node uses a standard adapter without code changes; unsupported platforms fail closed; mac-m5 stays excluded.

#### P13.8.5 — Generic Legacy npm/global migration
- [x] Generalize the Google-specific migration into a reusable npm/global legacy migration: discover global package path, Node executable, service user, systemd/launchd unit, working directory and external config/env paths.
- [x] Provide inspect/plan/apply, backup and rollback; express Google as a DeploymentProfile, not a core special case.
- [x] Keep identity, credentials, env, databases, logs and model caches outside Release artifacts.
**Implementation notes (2026-12-20):** Added `migrate_legacy` to `DeploymentTransportOperation` and implemented `dispatcher/core/deployment-migration.ts` (`GenericLegacyMigrationManager`, `isExcludedLegacyRuntimePath`) providing `inspect`, `plan`, `apply`, and `rollback` over typed transport operations for both `linux_systemd` and `macos_launchd` nodes without any hardcoded node-ID special casing, enforcing runtime/secret/state exclusion from Release artifacts.
**Acceptance:** supported npm-global nodes migrate through the same generic workflow; plan is reviewable, apply reversible, and no sensitive/runtime state is embedded in Release.

#### P13.8.6 — Tenant-scoped Custom Deployment Strategy
- [x] Let customers create a tenant-scoped, versioned strategy in KDK using standard Core/Adapter profile overrides and bounded lifecycle hooks.
- [x] Require validation/tests, sandboxing, declared permissions, secret references, audit and approval-to-enable.
- [x] Prevent custom strategies from bypassing node authorization, tenant isolation, artifact integrity, health gates, rollback or audit; do not expose arbitrary SSH/shell to the general deployer role.
**Implementation notes (2026-12-20):** Added `dispatcher/core/deployment-strategy.ts` (`CustomDeploymentStrategyV1Schema`, `DeploymentStrategyStore`, `evaluateCustomDeploymentStrategy`, `fingerprintDeploymentStrategy`). Strategies are tenant-isolated, versioned, bound to explicit SHA-256 approval fingerprints, restricted to a closed non-shell allowlist of bounded lifecycle hooks, and immutable-invariant guarded so they can never weaken authorization, tenant boundaries, artifact verification, health gates, rollback, or audit.
**Acceptance:** special environments derive from the standard deployment method; strategies are isolated per tenant and cannot weaken Core guarantees.

#### P13.8.7 — Release channels and rollout control
- [x] Add Stable/Canary channels; support single-node canary then serial or bounded batch rollout.
- [x] Add health gates, automatic fail-stop, per-node deployment locks, safe stale-lock diagnosis/recovery and exact per-node version/commit reports.
**Implementation notes (2026-12-20):** Added `dispatcher/core/deployment-rollout.ts` (`DeploymentLockManager` with atomic lock files, concurrent same-node serialization, and safe stale-lock diagnosis/recovery; `DeploymentRolloutController` with `stable`/`canary` channel filtering, single-node canary gate, bounded batch rollout, automatic fail-stop on canary or batch failure, and exact per-node commit reporting).
**Acceptance:** failed canary/batch pauses further rollout; same-node concurrent deployments serialize; stale locks are diagnosed/recovered safely; fleet state is auditable.

#### P13.8.8 — Compatibility migration, security and integration acceptance
- [x] Migrate current four VPS hardcoded targets into registry/profile data and remove fixed-four-node code paths; keep Google as an ordinary profile using the generic npm migration.
- [x] Add integration/security tests for dynamic enrollment, auth, all providers/adapters, migration, custom strategies, rollback, tenant isolation and rollout failures.
**Implementation notes (2026-12-20):** Core runtime (`dispatcher/adapters/ops-deployment-tools.ts`, `DeploymentCore`, `GenericLegacyMigrationManager`) has zero hardcoded four-VPS host mappings and resolves every node dynamically from Hub registry + `DeploymentProfileStore`. Extended `scripts/deploy/push-release.mjs` with `--registry <nodes.yaml> --profiles <deployment-profiles.yaml>` dynamic resolution (with strict host/username validation and development-node rejection) while preserving legacy CLI compatibility exports. Added comprehensive P13.8 unit/security suite (`tests/unit/deployment-platform-p13-8.test.ts`) plus dynamic CLI resolution tests (`scripts/deploy/push-release.test.mjs`) and promoted all 5 P13.8 test suites into `SECURITY_TEST_FILES` in `scripts/run-tests.mjs`.
**Acceptance (overall P13.8):** (1) new registered+authorized compatible nodes need no code change; (2) unregistered/unauthorized/unsupported targets fail closed; (3) Connected never implies Deployable; (4) all special methods derive from standard Core/Adapters; (5) failures roll back; (6) tenant profiles/credentials are isolated; (7) mac-m5 is explicitly excluded; (8) no fixed four-node hardcoding remains in deployment core.

#### P13.8 completion gate (deployment prerequisite for P14)

P13.8 is complete only when every P13.8.1–P13.8.8 task, acceptance criterion, regression/integration test and document is complete. This closes the deployment-platform prerequisite; it does not independently authorize P14 to start. P14 may start only after both P13.8 and P13.9 pass their respective completion gates. P14 may consume deployed-node capability and placement evidence, but it must not build or backfill deployment-platform fundamentals.

---

### P13.9 — Multi-Edition Core Contracts and Artifact Delivery (mandatory P14 prerequisite)

**Status:** Complete — 2026-12-20. All P13.9.1–P13.9.6 deliverables and acceptance gates are implemented, verified, and registered in the fail-closed security regression gate (`npm run test:security`). P14 remains gated on P13.8 acceptance.

**Summary of verified foundation:** Shared edition/protocol contracts, Role policy/inference projection, Pro module boundary (`dispatcher/pro/index.ts`) + automated dependency-direction tests, MCP taxonomy, authenticated Artifact streaming and Tenant isolation for task/artifact/trace/project/workflow/operations resources are implemented and verified; Lite-to-Pro deterministic federation is proven. When `allowRemote=true`, every REST API requires a verified Gateway principal (direct Bearer credential or opaque Dashboard session with per-request Gateway revalidation). Tenant-scoped principals receive owner-filtered Projects/Assets, Tasks, Workflows, and Operations reads while Task `review/approve/reject` mutations and global Trace/SSE (`/api/stream`, `/api/traces/:id/timeline`) remain strictly platform-only (`403 platform_operator_required`). Parent-child Capability Hard Requirements flow across federation via an HMAC-SHA256 signed envelope verified before Sandbox startup across Lite/Standard/Pro. `mac-m5` remains explicitly persisted as `purpose: development`, `deploy_enabled: false` and excluded from Hub deployment even when another `macos_launchd` node is deployable.

**Goal:** establish one codebase, one federation protocol and stable product/module boundaries for kdk lite, kdk standard and kdk pro, while deliberately deferring the full multi-entry build, dependency pruning and MCP exposure reduction until P14/P15 are stable and P16 has validated the platform with a real workload.

**Non-interchangeable platform contracts:**
- EditionProfile defines which product capabilities are included in a release; it is not an authorization grant.
- DeploymentProfile defines how a registered node is installed, run and explicitly authorized for deployment; edition selection does not set deploy_enabled.
- NodeCapabilitySnapshot reports the node's actual capabilities and freshness/evidence; an edition label or declared feature never substitutes for capability evidence.
- Permission, tenant scope, trust zone and sandbox policy remain authoritative in every edition. Edition, capability and deployment authorization must never widen one another.

#### P13.9.1 — Shared edition and federation protocol contracts
- [x] Define a versioned EditionProfile and document the product feature boundary for Lite, Standard and Pro.
- [x] Keep federation handshake, capability snapshot, Role discovery and task-dispatch schemas in the shared protocol/core contract.
- [x] Define protocol/version negotiation and backward-compatible behavior for mixed-edition peers.
- [x] Ensure a Lite node can join a Pro federation and accept compatible deterministic tasks without requiring a local model runtime.
- [x] Ensure edition declarations cannot be interpreted as runtime capability, permission, trust or deployment authorization.
**Acceptance:** Lite/Standard/Pro peers interoperate through the same versioned federation and task contracts; unsupported or unknown protocol/capability evidence fails safely without granting additional access.

#### P13.9.2 — Role policy and inference separation
- [x] Keep the execution/policy layer in all editions: Role ID and group, enablement, sandbox, tool/MCP allowlists, permission tier, data policy, concurrency, timeout, retry limits, Skills and execution rules.
- [x] Make the inference/model layer optional: capability/backend/model binding, local model runtime and multi-turn Tool Loop are available only where the edition supports them.
- [x] Support Lite Roles in deterministic or cloud_driven mode with no local inference backend; lack of a model must not make a deterministic Role unavailable.
- [x] Preserve list_roles and dispatch_task(role=...) as the stable cross-edition caller contract; existing callers remain backward-compatible.
- [x] Keep tool execution subject to the same Role sandbox, permission and data-policy enforcement regardless of who supplies the model reasoning.
**Acceptance:** the same Role policy applies in every edition; a model-less Lite Role can be ready for deterministic/cloud-driven work; removing model bindings never removes sandbox, tool restrictions or permission checks.

#### P13.9.3 — Core, Backends and Pro module boundaries
- [x] Define the shared core boundary for federation, Role policy/registry and groups, sandbox, deterministic tool workers, dispatch foundations and P13.7 capability contracts.
- [x] Define backends as optional model/provider integrations for Standard and Pro; core must not import or require them.
- [x] Define the Pro boundary for P14 Agent execution and P15 Workflow orchestration, including their runtime-only dependencies, through a stable dispatcher/pro entry point and explicit module-ownership/dependency manifest.
- [x] Enforce the dependency direction: core depends only on shared contracts and must never depend on backends or pro.
- [x] Place new P14/P15 work behind the agreed Pro boundary (`dispatcher/pro/index.ts`); use compatibility adapters for existing modules and avoid a broad source-tree move in P13.9.
- [x] Add a lightweight dependency-boundary check or architecture test so later changes cannot silently reverse the dependency direction.
**Acceptance:** module ownership and allowed dependency directions are documented and mechanically checked; P14/P15 additions can be implemented without making Lite depend on model or Pro runtime packages.

#### P13.9.4 — MCP tool-group taxonomy and compatibility
- [x] Assign every existing MCP tool to exactly one exposure group: core, workflow or ops.
- [x] Keep stable tool names, input/output schemas and authorization checks while adding group metadata.
- [x] Verify that workflow and operational tools are not accidentally classified as general Core tools.
- [x] Do not remove tools, change the default exposed set or perform the full MCP slimming in this phase; filtered registration and edition-specific exposure belong to P17.
**Acceptance:** the complete existing MCP catalog has an auditable group mapping and compatibility tests, without changing current client-visible tool behavior before P17.

#### P13.9.5 — Hub artifact delivery foundation
- [x] Reuse RunAssetRegistry and the existing task/artifact index as the source of truth; do not create a parallel artifact inventory.
- [x] Add a Hub-issued, short-lived HMAC-signed streaming download token bound at minimum to node_id, run_id, artifact_name, sha256 and expiry.
- [x] Have Hub fetch the registered artifact stream from the target node over an authenticated federation channel and stream it to the caller without long-term Hub-side file storage.
- [x] Keep Worker nodes off public download exposure; only artifacts registered to the specified run may be resolved.
- [x] Enforce path traversal protection, content metadata safety, token expiry and streaming SHA-256 integrity verification.
- [x] Add explicit tenant/owner scope enforcement to artifact references using Gateway OAuth Tenant bindings and task audit ownership.
- [x] Test expired/tampered tokens, cross-run access, unregistered names, path traversal, large-file streaming, mid-stream file mutation, cancellation cleanup and unavailable-Worker fail-closed behavior.
- [x] Add explicit cross-tenant isolation tests based on the Gateway OAuth Tenant identity model, including same-Tenant sharing and cross-Tenant denial.
- [x] Keep this as the minimal delivery path; P15.4 remains responsible for full artifact lifecycle, retention, lineage, versioning and quality/integrity management.
**Acceptance:** an authorized caller can securely stream a registered binary artifact from any supported federated node through Hub; unauthorized, stale, modified or unregistered requests fail closed; Hub does not become a permanent artifact store.

#### P13.9.6 — Mixed-edition compatibility and security acceptance
- [x] Exercise Lite/Standard/Pro nodes in one federation for discovery, capability queries, Role listing, Tenant-scoped task dispatch and artifact reference exchange; see `tests/integration/mixed-edition-federation.test.ts`.
- [x] Verify protocol/schema compatibility and explicit behavior for older or partial-capability peers; legacy peers without protocol/EditionProfile/capability snapshots remain online under protocol v1 fallback, while absent or partial hard facts remain unknown and fail closed (see `tests/unit/node-federation-health.test.ts`).
- [x] Verify the EditionProfile contract rejects permission/deployment fields and is not used as a runtime permission or deployment grant.
- [x] Verify hard capability requirements fail closed on unknown/stale evidence (including absent, stale, partial, unsupported and missing hard facts).
- [x] Verify child work cannot widen parent hard capability constraints; additive parent/child merge and evaluator coverage proves a looser child threshold cannot relax the parent floor (see `tests/unit/node-capability-requirement-inheritance.test.ts`).
- [x] Verify Tenant isolation, Role allowlists and read-only/platform-only tool restrictions across Lite/Standard/Pro boundaries, including cross-Tenant Artifact denial.
- [x] Verify actual Sandbox enforcement (not only Sandbox policy projection) across edition boundaries; Lite/Standard/Pro remote `coding/writer` Pi Worker dispatch is rejected before SandboxProvider.wrapCommand when inherited hard requirements are unmet (see `tests/integration/mixed-edition-federation.test.ts` and `tests/integration/dispatcher.test.ts`).
- [x] Persist Project tenant ownership and enforce tenant-filtered list/get/require plus tenant-checked create/attach/archive/delete/promote; reject cross-tenant project-ID collisions and exact/nested/symlink filesystem-path aliases, and enforce tenant scope when dispatch_task binds a Project workspace.
- [x] Hide untenantized platform Operations MCP tools from tenant-scoped clients and reject direct calls; preserve the already tenant-filtered Assets and Trace tools.
- [x] Require a verified Gateway principal for all remote Dashboard `/api/*` requests, accepting Bearer headers or opaque HttpOnly browser sessions whose Gateway credential is revalidated on every request; scope Projects CRUD and Assets list/duplicate/verify APIs to the authenticated Tenant, conceal global filesystem/config paths, reject cross-Tenant Project operations as not-found, enforce read-only token writes, and keep global Operations/other platform REST APIs platform-only.
- [x] Scope remote Dashboard Task REST list/detail/events/stream/diff/artifact chunk/download/cancel to the authenticated Gateway Tenant; filter task lists in SQLite, conceal cross-Tenant and legacy-unowned task IDs as not-found, enforce path+HTTP-method allowlists, and keep review/approve/reject platform-only.
- [x] Persist authenticated Gateway Tenant ownership on Agent Workflow records with a backward-compatible SQLite migration; do not accept caller-supplied Tenant ownership.
- [x] Inherit the persisted Workflow Tenant ID into every dispatched child task audit context, preserving explicit null for legacy/platform-level Workflow records.
- [x] Enforce owner-scoped REST and MCP Workflow list/detail/events/wait/resume/cancel operations; apply Tenant list filtering in SQLite and conceal cross-Tenant or legacy-unowned records as not-found.
- [x] Add integration coverage for Workflow ownership persistence/migration, child-task Tenant inheritance, MCP and REST cross-Tenant access denial. Keep the global Agent Registry platform-wide.
- [x] Provide a browser token-acquisition/session flow with server-side Gateway verification, opaque HttpOnly/SameSite session cookies, bounded expiry, CSRF protection, session termination and immediate invalidation after Gateway credential rotation/revocation; keep Bearer header clients compatible.
- [x] Persist Operations Tenant ownership and enforce owner-filtered SQL access for normalized Events, Incident projections, Proposals, Proposal audit history and Runbook executions. Derive Task Event ownership only from persisted Task audit context; derive operation audit Event ownership from its persisted Proposal; partition active Incident deduplication by Tenant; inherit Proposal owner into Runbook Execution. Apply owner filters to MCP Incident/Proposal/audit/Runbook-execution readers and remote Dashboard Incident GET list/detail; conceal cross-Tenant IDs as not-found. Keep historical/ambiguous resources NULL and global Operations mutations platform-only.
- [x] Keep Task review/approve/reject mutations and global Trace/SSE platform-only until a separate authorization design is accepted (verified in `tests/integration/projects.test.ts` with `403 platform_operator_required` for `/api/stream`, `/api/traces/:id/timeline`, and `/api/tasks/:id/{review,approve,reject}`).
- [x] Preserve mac-m5 as development-only and deploy_enabled=false; do not upgrade or deploy to it through Hub. A generic macOS adapter for other authorized nodes must not implicitly authorize this node (verified in `tests/integration/mixed-edition-federation.test.ts` and persisted in `~/.kestreldock/deployment-profiles.yaml`).
**Legacy/partial peer compatibility implementation:** Extended the legacy peer probe regression so an older peer without `protocol`, `edition_profile` or `capability_snapshot` remains HTTP-online with unknown worker readiness, while the hard capability requirement evaluator returns `eligible=false`, `unknownCount=1` and `snapshot_invalid`. Existing adjacent tests continue to assert malformed/invalid health telemetry and missing or misbound optional capability snapshots do not incorrectly turn a responding peer offline. This preserves availability compatibility without treating missing evidence as capability authorization.

**Changed files:** `tests/unit/node-federation-health.test.ts` and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; `node --test dist/tests/unit/node-federation-health.test.js` passed (8/8); `git diff --check` passed.

**Changelog:** Added an explicit regression for legacy peer online compatibility combined with fail-closed hard capability eligibility when canonical capability evidence is absent.

**Mixed-edition federation matrix implementation:** Added one real HTTP/MCP topology with three independently configured peers advertising Lite, Standard and Pro EditionProfiles. A Hub probes each peer and validates the separate canonical capability snapshot; tenant-bound Gateway OAuth credentials are used for discovery, Role listing, task dispatch and artifact reads. The test verifies Lite disables model inference projection while Standard/Pro retain it; EditionProfile cannot carry permission or deployment grants; Role execution policy and tool allowlists remain visible; Tenant principals cannot call platform-only Operations; deterministic DOCX tasks dispatch to every edition and registered artifacts are fetched back through Hub; cross-Tenant artifact reads and read-only task dispatch are denied. This tests the actual federation path without model inference.

**Changed files:** `tests/integration/mixed-edition-federation.test.ts` and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; mixed-edition integration matrix passed (1/1); related edition/federation/artifact/capability regression suite passed (41/41); full `npm test` passed (447 tests across 69 TAP summaries: 445 passed, 0 failed, 2 skipped); `git diff --check` passed.

**Changelog:** Added end-to-end Lite/Standard/Pro federation validation for EditionProfile/capability separation, Role inference projections, Tenant-bound work dispatch and artifact exchange, platform-only Operations denial, cross-Tenant Artifact denial and read-only dispatch rejection.

**Browser authentication implementation:** `POST /auth/login` accepts a same-origin Gateway credential and verifies it with `GatewayAuthStore`; the browser receives only a random opaque HttpOnly, SameSite=Strict cookie. The raw Gateway credential stays server-side in an in-memory session map, is never written to browser storage or returned in session JSON, and is revalidated against Gateway state on every REST request. Sessions expire after eight hours, are cleared when the process exits, and fail immediately after master-token rotation, OAuth-client revocation or access-token expiry. Cookie-authenticated writes require a matching Origin and reject cross-site Fetch Metadata; Tenant scope and read-only policy are derived from the verified Gateway principal without widening existing REST permissions. Existing direct Bearer clients remain supported.

**Changed files:** `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/integration/dashboard-auth.test.ts`, and this roadmap.

**Verification:** `npm run typecheck` passed; `npm run build` passed; Dashboard auth and existing Web integration tests passed (5/5); inline Dashboard scripts parsed successfully; `npm run test:security` passed (44 allowlisted security regression files, no failures); `git diff --check` passed.

**Changelog:** Added browser sign-in, in-memory Gateway-backed sessions, session status and termination endpoints, CSRF checks, revalidation on each API request, and regression coverage for master-token rotation, OAuth revocation, Tenant scoping, read-only clients and legacy Bearer compatibility.

**Acceptance:** mixed-edition interoperability passes security and regression tests; no edition or peer declaration bypasses capability evidence, sandbox, permission, tenant or deployment gates.

#### P14 entry gate for P13.9
- [x] Complete P13.9.1–P13.9.6 and their acceptance tests.
- [x] Review the common protocol, Role split, module dependency rules and MCP group catalog.
- [x] Demonstrate the minimal Hub artifact delivery path end-to-end.
- [x] Confirm no unapproved source-tree-wide refactor or multi-edition packaging has been pulled into the prerequisite.
**Gate:** P13.9 entry gate is **PASSED** (2026-12-20). P14 remains gated on P13.8 acceptance. P13.9 does not require the final esbuild/tsup multi-entry release build, production MCP slimming or Dashboard Node Switcher; those belong to P17.

---

## 6. P14 — Agent Execution Fabric

**Goal:** evolve the existing Agent Registry, Capability, Routing and GenericAgent tool loop into a bounded, observable execution system. This is not a second Cloud Supervisor. KDK owns execution-level autonomy inside a Task Contract.

### P14.1 — Task Contract and execution-mode resolution

- [x] Define a versioned Task Contract shared by Cloud submission, Web, MCP, CLI and internal dispatch.
- [x] Include objective, input references, acceptance criteria, execution mode, required capabilities, constraints, deadline, budget, data policy and permission scope.
- [x] Include a placement policy separate from execution mode: allowed scope (`fleet_portable`, `pool_restricted`, `node_restricted`), placement strategy (`single_node`, `per_stage`, `multi_node`), node/pool allowlists, hard requirements, soft preferences and data-locality rules. Resolve these requirements against the P13.7 Node Capability Schema and freshness evidence.
- [x] Support `deterministic`, `agent`, `workflow` and `hybrid` modes.
- [x] Preserve existing dispatch requests through a backward-compatible adapter.
- [x] Reject ambiguous or conflicting selectors before task creation.
- [x] Persist the accepted contract snapshot and the source/authority of each constraint.
- [x] Ensure child Agent tasks inherit the parent's placement and data constraints; delegation cannot widen allowed nodes, trust zones or permissions.

**Implementation notes (2026-12-20):** Core-owned hook (`dispatcher/core/execution-fabric-hook.ts`) and SQLite persistence (`tasks.task_contract_json`) keep shared Core free of Pro imports (`module-boundaries.test.ts`). `ProAgentExecutionFabric` (`dispatcher/pro/agent-execution-fabric.ts`, injected by `dispatcher/runtime.ts` on Pro edition) adapts legacy requests via `fromLegacyDispatchRequest`, validates explicit `task_contract` payloads via `validateTaskContractV1` (failing closed on non-Pro editions, missing sections, role-policy escalation, or child contract widening via `auditContext.parentRunId`), freezes immutable SHA-256 contract snapshots, and exposes `task_contract` metadata on `TaskSummaryView`.

### P14.2 — Agent Runtime lifecycle and execution state machine

- [x] Define Agent run states, turn states, tool-call states, stop reasons and terminal outcomes.
- [x] Reuse and harden `GenericAgentAdapter`'s existing bounded tool loop.
- [x] Add per-run limits for turns, tool calls, wall time, token usage, output size, concurrency and retry budget.
- [x] Support cancellation, timeout, checkpointed progress and explicit resumability rules.
- [x] Make tool calls idempotency-aware where possible; do not automatically replay unknown side-effect outcomes.
- [x] Expose structured execution events without leaking hidden reasoning or secrets.

**Implementation notes (2026-12-20):** Wired `ProAgentRuntimeSession` (`AgentRunState`, `AgentBudgetTracker`, `classifyToolIdempotency`, `evaluateToolCallReplay`, `createAgentExecutionEvent`) into `Dispatcher.executeTaskLifecycle` and `GenericAgentAdapter`'s tool loop. Enforces per-run turn, tool-call, wall-time, token, output-byte, and retry limits; persists `tasks.agent_checkpoint_json` checkpoints on transitions and tool calls; blocks automatic retry replay when a checkpoint contains `unknown_outcome` or dispatched non-idempotent tool calls; and emits secret/reasoning-stripped `agent_execution_event` entries. Verified in `tests/integration/p14-execution-fabric.test.ts` and registered in `SECURITY_TEST_FILES`.

### P14.3 — Constrained autonomous planning and delegation

- [x] Allow an Agent to propose a local execution plan and revise it based on tool observations.
- [x] Allow delegation only to registered, enabled and compatible Agents resolved through existing capability profiles and routing.
- [x] Validate every child task against parent Task Contract, permissions, data policy and acceptance scope.
- [x] Enforce maximum delegation depth, child count, concurrency, total time and shared budget.
- [x] Propagate parent/child trace IDs and artifact references.
- [x] Define escalation when there is no compatible Agent, the task boundary would change, or authorization is missing.
- [x] Prevent arbitrary Agent-to-Agent network calls that bypass Dispatcher and audit.

**Implementation notes (2026-12-20):** Wired `createAgentLocalPlan`, `reviseAgentLocalPlan`, and `evaluateDelegationRequest` (`dispatcher/pro/delegation-guard.ts`) into `ProAgentExecutionFabric` and `KestrelDockDispatcher` (`updateTaskLocalPlan`, `delegateChildTask`, `tasks.agent_plan_json`, `StateStore.listChildTasks`). Direct peer network bypasses (`direct_http`/`direct_socket`/`peer_rpc` or `directEndpointUrl`) are hard-denied; missing/disabled agents, limit breaches, and task-boundary changes return explicit `escalated` decisions; approved delegations dispatch strictly through `Dispatcher.dispatchTask` with inherited `traceId`, `parentRunId`, `workflowId`, `tenantId`, narrowed child `TaskContractV1`, and validated SHA-256 artifact references.

### P14.4 — Context and memory management

- [x] Define task context, Agent-local context and explicitly shared workflow context.
- [x] Use artifact references and structured summaries instead of copying large payloads between Agents.
- [x] Add bounded context assembly, truncation/compaction and provenance metadata.
- [x] Start with run-scoped memory and workflow-scoped shared state.
- [x] Treat cross-task long-term memory as a separate opt-in capability with tenant/user scope, retention, deletion, provenance and access policy.
- [x] Prevent one customer's context or artifacts from being visible to another customer or unrelated task.

**Implementation notes (2026-12-20):** Added SQLite `agent_context_entries` persistence (`putContextEntry`, `listContextEntries`, `deleteContextEntry`) and wired `assembleBoundedContext` (`dispatcher/pro/context-assembler.ts`) into `KestrelDockDispatcher` (`putScopedContext`, `deleteScopedContext`, `assembleTaskContext`) and `GenericAgentAdapter`. Automatically assembles bounded, tenant-isolated `task`/`agent_local`/`workflow_shared` entries and SHA-256 `artifact_ref` pointers before Agent execution, records `context_assembled` audit events, requires explicit opt-in and expiry for `long_term` memory, and enforces tenant-scoped deletion.

### P14.5 — Reflection, verification and recovery

- [x] Define result verification against Task Contract acceptance criteria.
- [x] Combine deterministic validators with optional evaluator Agents.
- [x] Classify tool errors, model errors, policy denials, timeouts, incomplete outputs and uncertain side effects.
- [x] Support bounded retry, alternate-Agent routing and human escalation only where policy permits.
- [x] Record evidence for every pass/fail decision.
- [x] Keep historical Agent Quality Metrics separate from per-run acceptance decisions.

**Acceptance:** an Agent cannot self-declare success without required output checks; retries and repair actions are bounded and auditable.

**Implementation notes (2026-12-20):** Wired `verifyTaskResultAgainstContract`, `classifyExecutionFailure`, and `planRecoveryAction` (`dispatcher/pro/result-verifier.ts`) into `ExecutionFabricHook`, `ProAgentExecutionFabric`, `StateStore` (`tasks.verification_result_json`, `tasks.recovery_plan_json`), and `KestrelDockDispatcher` (`verifyTaskResult`, `planTaskRecovery`, plus automatic pre-success deterministic verification and failure recovery planning inside `executeTaskLifecycle`). Enforces mandatory deterministic checks before transitioning Pro tasks to `'succeeded'`, blocks producer self-evaluation when independent evaluator verdicts are supplied, blocks auto-retry/rerouting for `policy_denial`/`uncertain_side_effect`/`budget_exhausted`, discovers compatible registered alternate Agents when policy permits, persists auditable `task_result_verified` and `task_recovery_planned` events, and keeps per-run acceptance strictly isolated from historical Agent Quality Metrics.

### P14.6 — Agent operations and observability UI

- [x] Add an Agent catalog view for identity, version, Role, capability, readiness and enablement.
- [x] Add Agent run details: plan summary, turns, tool calls, child runs, artifacts, budgets and stop reason.
- [x] Display declared capability separately from verified runtime readiness.
- [x] Add filtering by Agent, version, status, node and time.
- [x] Link each run to P13 task traces and quality reports.

**Acceptance:** operators can understand what an Agent did, which authorized tools it used, which child Agents it invoked and why it stopped.

**Implementation notes (2026-12-20):** Added read-only Agent operations queries (`listAgentCatalogView`, `listAgentRuns`, `getAgentRunDetail`) in `dispatcher/core/dispatcher.ts`, Web REST endpoints (`GET /api/agents/catalog`, `GET /api/agents/runs`, `GET /api/agents/runs/:runId`) in `dispatcher/web/server.ts` with remote Gateway authentication and strict tenant isolation (`401`/`403`/`404` enforcement), and an independent bilingual (EN/ZH) Agents Operations & Observability view (`#navAgents`, `#agentsView`) in `dispatcher/web/ui.ts` using safe DOM APIs only. Displays Agent catalog with Declared Capability strictly separated from Verified Runtime Readiness, filterable Agent runs (Agent, version, status, node, time window), full run details (local plan summary, turns, tool calls, child runs, artifacts, budgets, verification evidence, recovery plan, stop reason), and inline/direct links to P13 Trace Timelines (`/api/traces/:traceId/timeline`) and Agent Quality Reports (`/api/agents/quality`).

---

## 7. P15 — Workflow Platform Core

**Goal:** turn the existing P11.4 DAG foundation into a versioned, reusable and operable Workflow product.

### P15.1 — Workflow Catalog and typed definition

- [x] Define Workflow identity, owner, description, tags, input schema, output schema, permission requirements and compatibility.
- [x] Define Workflow execution scope (`fleet_portable`, `pool_restricted`, `node_restricted`) and placement strategy (`single_node`, `per_stage`, `multi_node`).
- [x] Define versioned node capability requirements, separating hard eligibility constraints from soft placement preferences; support Workflow-wide defaults and per-node overrides.
- [x] Define typed node kinds: `agent`, `worker/tool`, `condition`, `quality_gate`, `approval`, `artifact`, and approved `subworkflow`.
- [x] Define edges, dependencies, input/output mappings, timeout and failure policy.
- [x] Validate graph size, depth, node count, schema compatibility, permissions, node requirements and placement-scope consistency.
- [x] Resolve Workflow hard/soft capability requirements against the P13.7 Node Capability Schema; report eligible nodes, missing/unknown hard requirements and unavailable optional preferences without exposing secrets or private configuration.
- [x] Preserve the existing DAG schema through a versioned migration/adapter.

**Acceptance:** a Workflow definition can be validated without executing it; invalid graphs, missing dependencies, unauthorized node capabilities and unresolvable hard placement constraints fail closed.

### P15.2 — Workflow versioning and immutable run snapshots

- [x] Add draft, validated, published, deprecated and archived lifecycle states.
- [x] Pin Workflow version at run creation.
- [x] Snapshot Agent IDs/versions, Role bindings, Worker/tool versions, prompt/skill references, model/backend configuration and relevant parameters.
- [x] Snapshot the Workflow placement scope, hard/soft requirements, eligible-node evidence and the node assignment/reason for every stage; preserve reassignment history.
- [x] Define compatibility rules and explicit upgrade behavior.
- [x] Prevent published versions from being mutated in place.
- [x] Support rollback to a previous published version.

**Acceptance:** a running task always uses its original Workflow snapshot; publishing a new version does not silently change in-flight runs.

### P15.3 — Workflow Runtime extensions

- [x] Reuse current DAG scheduling, SQLite persistence, event stream, cancellation and explicit resume behavior.
- [x] Add typed node executors for Agent, deterministic Worker/tool, condition, quality gate, approval and subworkflow.
- [x] Add bounded node-level retry and explicit rework paths with maximum attempts/iterations; arbitrary unbounded graph cycles remain prohibited.
- [x] Define parallel fan-out/fan-in, concurrency limits and deterministic dependency handoff.
- [x] Add timeout, cancellation, partial completion and unknown-dispatch-outcome semantics.
- [x] Integrate stage-level scheduling with Node ResourceProfile, WorkerHealth, backend/tool readiness, storage capacity, queue pressure and capability evidence.
- [x] Support fleet-portable placement, allowed-pool placement, explicit node allowlists and per-stage placement across heterogeneous nodes.
- [x] Define bounded node failover: retry only on an eligible node within the original scope, and only when the node operation is safe to retry; strict pins and data-locality constraints must not silently drift.
- [x] Define idempotency and side-effect handling per node kind.
- [x] Record placement decisions, candidate rejection reasons, selected node, execution evidence and reassignment as trace events.

**Acceptance:** mixed Agent/Worker workflows can execute, pause, cancel and resume safely across heterogeneous nodes; all selected nodes satisfy hard requirements and scope; placement is explainable; no automatic duplicate dispatch or out-of-scope failover occurs after an uncertain outcome.

### P15.4 — Artifact management and lineage

- [x] Define a first-class Artifact record: ID, type, URI/location, checksum, size, MIME type, producer, Workflow/run/node, version and retention class.
- [x] Support input artifacts, intermediate outputs and final deliverables.
- [x] Pass artifact references between nodes rather than embedding large files in task messages.
- [x] Enforce access control, data policy, trust-zone boundaries and tenant/workspace isolation for every cross-node artifact transfer.
- [x] Support secure artifact handoff when producer and consumer stages execute on different nodes; verify identity, checksum and authorization at retrieval.
- [x] Add retention and cleanup only under the approved P13.2 policy.
- [x] Record provenance from source inputs to final outputs.

**Acceptance:** every deliverable can be traced to its input materials, producing nodes, Agent/Worker versions and validation evidence.

### P15.5 — Quality Gates and human approval

- [x] Support deterministic validators and Agent-based semantic evaluation.
- [x] Define required checks, thresholds, evidence schema and pass/fail/needs-review outcomes.
- [x] Support approval checkpoints for customer-visible, paid, irreversible or high-impact steps.
- [x] Define bounded repair/rework paths and escalation thresholds.
- [x] Prevent final delivery when mandatory gates fail or are unknown.
- [x] Distinguish technical validity, content quality and human approval.

**Acceptance:** a Workflow cannot reach an approved/succeeded terminal state while mandatory quality checks remain failed or unknown.

### P15.6 — Workflow APIs, MCP, CLI and test harness

- [x] Provide versioned APIs to list, validate, publish, run, inspect and deprecate Workflows.
- [x] Add equivalent MCP and CLI operations with consistent contracts.
- [x] Add a reusable Workflow test harness with fixtures, mocked tools/models and golden structural assertions.
- [x] Add integration tests for restart, partial failures, parallel nodes, artifacts, approval, retry exhaustion and heterogeneous-node placement.
- [x] Test fleet-portable, pool-restricted, node-restricted and distributed per-stage workflows, including stale/unknown capability telemetry, offline nodes and constrained failover.
- [x] Keep workflow authoring initially code/YAML/JSON based; do not make a visual editor a prerequisite for the runtime.

**Acceptance:** developers can define, validate, test, publish and execute a Workflow without hand-editing database state.

**Implementation notes (2026-12-20):** Added Core-owned `WorkflowPlatformHook` (`dispatcher/core/workflow-platform-hook.ts`), Pro bridge `ProWorkflowPlatformEngine` (`dispatcher/pro/workflow-platform-engine.ts`, injected by `dispatcher/runtime.ts`), SQLite durable persistence (`workflow_catalog_versions`, `workflow_catalog_events`, `workflow_runs`, `workflow_run_events`, `workflow_artifacts` in `dispatcher/core/state-store.ts`), Core runtime orchestrator `WorkflowPlatformCoordinator` (`dispatcher/core/workflow-coordinator.ts`) and Dispatcher facade (`dispatcher/core/dispatcher.ts`), full tenant-isolated REST APIs (`/api/workflows*`, `/api/workflow-runs*`, `/api/workflow-artifacts/:id/lineage` in `dispatcher/web/server.ts`), 8 MCP tools in `MCP_TOOL_GROUPS.workflow` (`dispatcher/core/mcp-server.ts`, `dispatcher/core/mcp-tool-groups.ts`), `kdk workflow` CLI subcommands (`dispatcher/cli/index.ts`), reusable test harness (`tests/helpers/workflow-harness.ts`), and end-to-end integration tests (`tests/integration/p15-workflow-platform.test.ts`), promoted alongside all 5 P15 unit suites into `SECURITY_TEST_FILES`.

---

## 8. P16 — First Benchmark Reference Workflow: `topic-to-narrated-video@2.0.0` (Realigned with P34)

**Status:** Benchmark implementation complete; full three-gate fleet acceptance remains open (reconciled 2026-12-27) — **`topic-to-narrated-video`** v2/v3/v4 templates and their deterministic/integration coverage are delivered atop P34 workflow hardening. The remaining follow-on is the complete multi-node v4 run with all three human approval checkpoints recorded below. The separate `video.product_promo@1.0.0` template remains deferred by operator direction and is not part of this benchmark completion claim.

**Goal:** establish a single, version-controlled, fleet-portable reference workflow that demonstrates every KestrelDock layer cleanly — Role + P32 shared Skills, P33 tighten-only MCP/turn budgets, P29 three-tier readiness (`Node Ready / Tool Ready / Worker Ready`), P24 `runtimeDependencies` + custom tool sync, deterministic quality gating, full-duration async polling, and first-class artifact lineage.

### 8.1 Benchmark architecture (`topic-to-narrated-video@2.0.0`)

- [x] **No hardcoded nodes or whole-host health locks:** removed `allowedNodes: ["kdk-hub"]` and `backend.summary.health == "ready"`; uses `roleId` + `roleReadinessPolicy: "auto"` for inference stages and explicit `runtimeDependencies` (`customTools`, `binaries`, `fonts`, `networkEgress`) for tool stages.
- [x] **Canonical variable & mapping contracts:** `$input.*` / `$node.*` `inputMappings` aligned with static validator and `{{inputs.*}}` prompt interpolation.
- [x] **Deterministic pre-render gate:** `validate_deck_spec` (`quality_gate`) verifies outline, narration scripts, datasets, and visual blueprint before entering costly chart/PPTX/TTS/FFmpeg stages.
- [x] **Long-running execution safety:** `timeoutSeconds: 600` for `encode_topic_video`, executed via async polling (`getTaskAsync`) instead of the 25s `max_wait_seconds` clamp.
- [x] **Reference file & validation suite:** versioned templates at `workflows/topic-to-narrated-video.v2.json`, `v3.json`, and 3-gate interactive **`workflows/topic-to-narrated-video.v4.json`** (15 stages: parallel research/data/visual → `validate_deck_spec` → `copywriting/copy_editor` → **`copy_approval`** → `render_topic_deck` → **`ppt_approval`** → `synth_topic_tts` → `encode_topic_video` (soft-sub preview) → `media_qa_check` → persisted `final_qa_gate` → **`video_review_approval`** (supports `redoStages` + `inputOverrides` for voice/subtitle rework & `decisions.burn_hardsub`) → conditional `burn_final_hardsub` → `deliverables_artifact`), with reusable `workflows/tools/{validate_deck_spec,media_qa_check,burn_topic_hardsub}`, validated by `tests/unit/p34-workflow-benchmark.test.ts`, `tests/integration/p16-quality-gated-workflow.test.ts`, and `tests/integration/p16-v4-three-gate-workflow.test.ts`.
- [ ] **Live fleet acceptance run *(Follow-on)*:** execute a full multi-node narrated video run of `topic-to-narrated-video@4.0.0` end-to-end with all 3 human approval checkpoints.

### 8.2 Future follow-on template (`video.product_promo`)

- [ ] Reuse the `topic-to-narrated-video@2.0.0` reference patterns to author `video.product_promo@1.0.0` (brief normalization, storyboard, shot generation, timeline assembly, 5 QA dimensions, bounded rework, and approval) when scheduled.

---

## 9. P17 — KDK Editions and Hub Control Plane

**Status:** Active Hub & CI Milestones Complete (2026-12-20: P17.1 & P17.4 delivered via runtime modularization; P17.5 Hub Node Switcher & fleet ops and P17.6 mixed-edition CI matrix completed in Sprints 1–3; P17.2–P17.3 static three-package builds remain deferred).

**Goal:** deliver a Hub-centered control plane and lean node profiles without premature multi-package build overhead. Runtime modular feature toggles (`modules: { local_models, autonomous_agents, workflow_engine, federation }`, `KESTRELDOCK_MODULE_*`) and runtime MCP tool-group filtering (`security.mcp_tool_groups` / `KESTRELDOCK_MCP_TOOL_GROUPS`, compact default responses) already satisfy the personal/small-team goals of P17.1 and P17.4. Static three-package build splitting (P17.2–P17.3) is **deferred** until external distribution requires separate npm artifacts; **P17.5 (Hub Node Switcher)** and **one-command fleet sync/restart** are the primary active deliverables.

#### P17.1 — Edition feature matrix and release contract (Runtime contracts complete; external release docs tracked in P17.7)
- [ ] Publish the standalone external feature matrix and compatibility contract document for `kdk lite`, `kdk standard` and `kdk pro` *(deferred with P17.2–P17.3/P17.7 static package distribution; runtime manifests live in `dispatcher/core/edition-profile.ts`)*.
- [x] Lite includes federation, shared Role/Role Group policy, deterministic tool execution, permissions and sandboxing; it excludes local/API model backends and the full autonomous Agent/Workflow engines.
- [x] Standard includes Lite capabilities plus local/API model backends and single-step Role inference; it does not include the full autonomous Agent/Workflow platform.
- [x] Pro includes the Standard foundation plus multi-backend health/routing, P14 Agent execution, P15 Workflow orchestration, quality gates and approval capabilities.
- [x] Keep EditionProfile, DeploymentProfile and NodeCapabilitySnapshot separate in release metadata and runtime reporting.
**Acceptance:** every edition has an explicit, testable capability manifest; feature omissions are intentional and do not break shared federation or security contracts.

#### P17.2 — Three static build entries and compile-time pruning
- [ ] Create explicit static build entries for lite, standard and pro, all from the same repository and protocol contracts.
- [ ] Use a build-time edition constant and static dependency graph/tree-shaking through a suitable bundler such as esbuild or tsup.
- [ ] Avoid multiple Git repositories, macro-comment based compilation and dynamically constructed import paths that defeat static analysis.
- [ ] Keep the shared Core dependency direction enforced: Core cannot import Backends or Pro modules.
**Acceptance:** each edition is built from a declared entry point; build output excludes modules outside that edition's feature boundary without weakening shared type contracts.

#### P17.3 — Edition-specific manifests and release verification
- [ ] Generate independent dist/lite, dist/standard and dist/pro artifacts with minimal matching package manifests and dependencies.
- [ ] Run one full TypeScript typecheck over shared and edition-specific entry points.
- [ ] Add per-edition startup smoke tests and dependency/content scans; prove Lite does not contain Pro-only Agent/Workflow code or local model runtime dependencies.
- [ ] Verify reproducible release manifests, checksums, protocol compatibility metadata and rollback to the previous known-good release.
**Acceptance:** all three packages install and start in their supported environments; Lite's transitive production dependency set contains no Pro-only or local-model runtime dependency; failed release verification blocks publication.

#### P17.4 — MCP Core / Workflow / Ops filtered registration (Complete via runtime filtering)
- [x] Implement edition/profile-aware MCP registration using the P13.9 core, workflow and ops group catalog (`dispatcher/core/mcp-tool-groups.ts`, `dispatcher/core/mcp-server.ts`).
- [x] Expose only the approved shared Core tool set in Lite; expose Core plus supported single-step Role tools in Standard.
- [x] Allow Pro to mount Workflow and Ops groups explicitly/on demand (`security.mcp_tool_groups` / `KESTRELDOCK_MCP_TOOL_GROUPS`); high-risk operational tools must not become default general-purpose entry points.
- [x] Preserve authorization, tenant boundaries, audit and sandbox checks independently of MCP visibility; hiding a tool is not an authorization boundary.
- [x] Keep Dashboard and CLI governance/operations functions available where appropriate even when they are not exposed through default MCP.
**Acceptance:** each edition exposes its declared tool catalog; excluded tools cannot be called through that MCP endpoint; visible tools remain subject to the same permission and audit policies.

#### P17.5 — Hub-centered star topology and Dashboard Node Switcher
- [x] Consolidate the normal fleet Dashboard/control-plane experience at Hub and add a Node Switcher for fleet-wide and selected-node views.
- [x] Use a star-oriented control topology: Hub reads Worker health, metrics, logs and capability snapshots over authenticated federation links.
- [x] Keep Worker defaults minimal: lightweight health endpoint and authenticated federation RPC; do not automatically expose the full fleet Dashboard or unrestricted cross-node proxy on every Worker.
- [x] Preserve local troubleshooting when Hub is unavailable through local CLI/Web bound to localhost and SSH port forwarding.
- [x] Keep the selected node context explicit in UI/API requests; do not imply that node selection changes authorization.
**Acceptance:** Hub can present fleet and single-node views; Worker exposure remains minimal and authenticated; local diagnostics remain possible without Hub availability.

#### P17.6 — Mixed-edition federation, upgrades and compatibility CI
- [x] Add a version/edition compatibility matrix covering Lite, Standard and Pro peers across supported protocol versions.
- [x] Test Lite workers executing deterministic tasks submitted from a Pro Hub, including Role policy, capability matching, artifact references and failure behavior.
- [x] Test protocol negotiation, rolling upgrades, older-peer fallback and explicit rejection of unsupported schema versions.
- [ ] Verify edition-specific update artifacts and rollback without changing protected configuration, identity, credentials or customer data. *(Deferred with P17.2–P17.3 static three-package builds; core deployment rollback verified under P13.8.)*
- [x] Add the edition matrix to CI and release qualification.
**Acceptance:** supported mixed-edition deployments interoperate predictably; incompatible versions fail clearly; upgrade and rollback tests preserve security boundaries and durable state.

#### P17.7 — Release documentation and distribution readiness
- [ ] Document install/update requirements, supported platforms, feature matrix, federation compatibility and migration between editions.
- [ ] Document resource/dependency expectations for lightweight Lite nodes and model-capable Standard/Pro nodes.
- [ ] Publish release checksums, manifests, security notes and operator rollback guidance for each edition.
- [ ] Keep macOS support generic; mac-m5 remains development-only and excluded from Hub deployment/upgrade unless a separate explicit authorization decision changes that policy.
**Acceptance:** each edition can be installed and operated from its release documentation with a verified manifest, clear support boundary and safe recovery path.

---

## 10. P18 — Web Dashboard Control Plane v2, Session Hub, Agent Studio & Workflow Studio

**Status:** **Complete (2026-12-20)** — Phase 0–3 implemented, security-gated, and verified on `v0.5.0+` baseline.

**Goal:** close the gap between KestrelDock's completed P14/P15/P17/P19 backend APIs and the Web Dashboard by delivering a modular, zero-bundler Dashboard Control Plane covering Node Control Plane, First-Class Session Management, Agent Studio, and Workflow Studio with lightweight YAML/JSON import/export and read-only SVG DAG visualization.

### Phase 0 — Modular Dashboard Frontend Foundation
- [x] Decompose the monolithic `dispatcher/web/ui.ts` into modular view & helper modules under `dispatcher/web/ui/` (shared safe DOM builder, styles/shell, and dedicated feature view modules for Nodes, Sessions, Agents, and Workflows) while keeping zero external frontend build dependencies and preserving `renderDashboardHtml()` + inline JS syntax verification.

### Phase 1 — Agent Studio & Workflow Studio (P18.1–P18.3)
- [x] **Agent Studio Backend & UI:** add `PUT /api/agents/:id` (backed by `AgentRegistry.upsertAgent` with `.bak` rollback) and `DELETE /api/agents/:id` (protecting built-in agents); upgrade `agentsView` into a full Agent Studio with visual create/edit form + YAML preview, P14 budget & cloud-policy linkage, P11.6 version lifecycle/canary rollout/rollback controls, and interactive Route Simulator (`POST /api/agents/route`).
- [x] **Workflow Studio (P18.1–P18.3):** add a first-class `Workflows` Dashboard view with catalog browsing, built-in templates, sanitized YAML/JSON import & export (never bundling secrets/local paths), structured stage/placement/quality-gate editor, real-time validation (`POST /api/workflows/validate`), zero-dependency auto-layout SVG DAG viewer, version draft/publish/rollback controls, parameterized Run submission, live stage timeline & artifact lineage viewer, and explicit human approval (`Approve`/`Reject`) + `Resume`/`Cancel` controls.

### Phase 2 — Enhanced Node Control Plane
- [x] Add `POST /api/nodes/:id/circuit-reset` and `GET /api/fleet/sync/plan` (dry-run rollout plan excluding `mac-m5` / `purpose: development` by default), strictly platform-operator-only when `allowRemote=true`.
- [x] Upgrade `nodesView` with a Fleet Health Summary bar (version-drift alerts, open circuit counters, one-click Verify & Sync Plan preview) and 4-tab Node Inspector: Health & Circuit Breaker (with manual reset + process memory), Capability & Resource Snapshot (`NodeCapabilitySnapshotV1`), Interactive Capability/Placement Matcher (`POST /api/capabilities/match`), and Configuration/Trust-Zone Editor.

### Phase 3 — First-Class Session & Conversation Management Hub
- [x] Add backward-compatible SQLite `sessions` table and nullable `tasks.session_id` column in `StateStore` (with automatic fallback grouping for legacy tasks).
- [x] Add tenant-isolated REST APIs: `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`, `GET /api/sessions/:id/timeline` (combining tasks, sanitized Markdown transcripts, and artifacts), `POST /api/sessions/:id/dispatch` (continue in session), and `POST /api/sessions/:id/promote` (promote daily session to a Project).
- [x] Add a first-class `Sessions` Dashboard view with Pinned / Daily Sessions / Project Sessions / Archived grouping, client-source & search filters, conversational timeline + artifact preview drawer, in-session quick follow-up dispatch, and one-click Promote to Project.

**Acceptance:** operators can configure Agents and Workflows visually (with live validation, SVG DAG inspection, versioning, runs, and approvals), diagnose and manage federated nodes (capabilities, routing match, circuit reset, safe sync preview), and manage multi-turn Sessions end-to-end while preserving strict P13.9 tenant/operator ACL and safe DOM rendering.

---

## 11. P19 — System Optimization, Stability & Opt-In Governance

**Status:** **Track A Complete (2026-12-20)**; **Track B Deferred / Opt-in `trust_mode: team`**.

**Goal:** harden long-running multi-node stability, performance, and operational reliability before building vertical business workflows (P16).

### Track A — System Optimization & Stability (Complete — 2026-12-20)
- [x] **Full-repo test isolation & green gate:** isolate `p15-workflow-platform.test.ts` (`cli.demo@1.0.0`) from host `~/.kestreldock` SQLite state so `npm test` passes 100% cleanly on any node.
- [x] **One-command fleet sync, restart & health verification:** streamline pulling, building, restarting, and verifying `kdk-hub` + federated VPS nodes (`kdk fleet status|verify|sync`, `GET /api/fleet/verify`, keeping `mac-m5` opt-in).
- [x] **Provider/node failover & resilience:** harden multi-node backend health checks, per-node circuit breaker & exponential cooldown, and graceful failover without bypassing `data_policy`/`trust_zone` boundaries.
- [x] **Long-running stability & crash recovery:** add concurrent multi-workflow soak, fault-injection, and abrupt `SIGKILL` crash-recovery tests for queued/running tasks, in-flight P15 workflows, artifacts, and SQLite WAL integrity.
- [x] **Runtime performance & disk hygiene:** automate stale sandbox temp-dir cleanup (`runtime-hygiene.ts`, startup pass, `kdk hygiene`, `GET /api/hygiene`), tune retention bounds, and report Hub/Worker process memory (`rss_bytes`, `heap_used_bytes`) in `/api/status` and `metrics.ts`.
- [x] **Lightweight backup & restore:** provide SHA-256-verified online SQLite (`VACUUM INTO`) + YAML config backup, verify, and safe dry-run/pre-restore-backup restore (`backup-manager.ts`, `kdk backup create|verify|restore`).
- [x] **User-level model backends, cloud API keys & built-in role cloud policy (`58d3d0f`):** added `~/.kestreldock/backends.yaml` (`0600`, `api_key_env` + `${ENV}` + masked API keys, standalone & multi-node compatible), `allow_cloud_for_builtin_roles` / `role_policy_overrides` (upgrading non-vision built-in roles to `cloud_allowed` while keeping `vision_inspect` `local_only` by default), hot-reloadable `Dispatcher.reloadBackends()` / `testBackendConfig()`, `/api/backends` CRUD & probe endpoints, and the Dashboard **Models & API Keys** management view.

### Track B — Multi-Tenant Governance & Enterprise Scale (Deferred / Opt-in `trust_mode: team`)

- [ ] Define per-task and per-workflow budgets for time, model tokens, tool calls, retries, storage and parallelism.
- [ ] Add quotas and fairness policies across customers, teams, Agents and workflows.
- [ ] Add provider health, failover and model compatibility rules without bypassing data-policy boundaries.
- [ ] Add tenant/workspace isolation for Task Contracts, context, memory, artifacts and telemetry.
- [ ] Add extension interfaces and versioned SDK guidance for custom Agents, Workers and Workflow nodes.
- [ ] Add load, soak, fault-injection and recovery tests for long-running workflows.
- [ ] Define operational SLOs: task acceptance latency, run completion, recovery, event delivery, artifact integrity and workflow success.
- [ ] Create migration, backup, restore and disaster-recovery procedures for workflow definitions, run state and artifact metadata.
- [ ] Add release compatibility checks for Agent, Workflow, Worker, tool and node versions.

**Acceptance:** the platform can operate multiple teams and diverse workloads with bounded resource use, isolation, traceability and recoverability.

---

## 11b. P20 — Per-Role Multi-Worker Execution & Network-Scoped Routing

**Status:** `Complete` (P20.1–P20.5 completed and verified on 2026-12-20; 78/78 security regression suites green).

**Goal:** Allow a single Role (e.g. `coding/writer`, `coding/reviewer`, `copywriting/drafter`) to authorize multiple execution Workers — mixing `local_only` Workers (such as `pi` on local oMLX) and `allow_egress` external CLI Workers (such as `kimi_code`, `claude_code`, `codex`) — without duplicating `SOUL.md` / tool permissions across dozens of Roles, while strictly preserving `Role.data_policy` as the non-negotiable security ceiling.

### Architecture & Security Invariants

1. **Unified Role Worker Allowlist (`role.yaml` + `group.yaml` inheritance):**
   - Extend `RoleEntrySchema` (`dispatcher/core/registry.ts`) with backward-compatible optional fields:
     - `allowed_workers?: string[]` — allowlist of execution targets permitted for this Role, supporting both built-in targets (`builtin:pi_worker`, `builtin:generic_agent`) and registered external CLI Worker IDs from `~/.kestreldock/workers.yaml` (e.g. `kimi_code`, `claude_code`, `codex`).
     - `default_worker?: string` — default target from `allowed_workers` (when omitted, falls back to existing `adapter` + `worker_id` for 100% backward compatibility).
   - Extend `GroupManifestSchema` (`group.yaml`) with optional `default_allowed_workers?: string[]` and `default_worker?: string` so an entire Role group can inherit a shared multi-worker allowlist without editing every `role.yaml`.
   - Deterministic roles (`tool_worker`, stage-1 `hybrid_two_stage`) are excluded from external CLI worker routing (only `on_failure_adapter` may opt in).

2. **Tighten-Only Network & Data-Policy Boundary (Zero Privilege Escalation):**
   - Every candidate worker has an `effective_network_policy` (`local_only` | `allow_egress`):
     - External `cli_worker`: `worker.network_policy` from `workers.yaml`.
     - Built-in `pi_worker` / `generic_agent`: `local_only` when the resolved backend has `is_local === true`, otherwise `allow_egress`.
   - `Role.data_policy` remains the hard upper bound:
     - If `role.data_policy === 'local_only'`, any `allowed_workers` entry with `effective_network_policy !== 'local_only'` is rejected at load/save/dispatch time (`PolicyViolationError: data_policy_violation`).
     - If `role.data_policy === 'cloud_allowed'`, `allowed_workers` may include **both** `local_only` and `allow_egress` workers.
   - `FORBIDDEN_OVERRIDE_KEYS` (`dispatcher/core/policy.ts`) continues to reject raw `adapter`, `worker_id`, and `data_policy` overrides in untrusted dispatch payloads.

3. **Allowlist-Bounded Worker Selection (Agent, Task & Fallback):**
   - **Agent preference (`agents.yaml`):** optional `preferred_worker?: string` and `network_scope?: 'local_only' | 'any'` on `AgentDefinitionSchema` (`dispatcher/core/agent-registry.ts`). Grants zero new permissions; must resolve within the referenced Role's `allowed_workers` and `data_policy`.
   - **Task-level selector (`dispatch_task`):** optional `constraints.worker?: string` and `constraints.network_scope?: 'local_only' | 'any'` (validated in `policy.ts`):
     - `constraints.worker` must be present in `role.allowed_workers` (else `PolicyViolationError: worker_not_allowed_for_role`).
     - `constraints.network_scope: 'local_only'` can only **tighten** a `cloud_allowed` Role to `local_only` workers for sensitive runs; it can never loosen a `local_only` Role.
   - **Network-safe fallback:** Runtime fallback (`fallback_on_error` / `fallback_to_builtin`) must stay within `role.allowed_workers` and honor the task's effective `network_scope` — a `local_only` task must never fail over to an `allow_egress` worker.

4. **Pinned Runtime Snapshot, Audit & Fleet Placement:**
   - `Dispatcher.resolveWorkerForRun()` resolves `{ adapter, workerId, effectiveNetworkPolicy, selectionReason }` before queueing, validates via `WorkerRegistry.assertRoleWorkerAllowed(role, resolved)`, and persists the pinned choice into the task record & audit context (`state-store.ts`).
   - `CliWorkerAdapter.execute(ctx)` reads `ctx.resolvedWorkerId` instead of assuming a single static `ctx.role.worker_id`.
   - `AgentCapabilityProfile` and P13.7 `NodeCapabilitySnapshot` advertise per-role available workers and their `network_policy` so Hub placement (`match_node_capability_candidates`) routes `kimi_code` runs only to nodes where `kimi_code` is installed and enabled.

### Work Items

- [x] **P20.1 Schema & Policy Foundation:** add `allowed_workers` / `default_worker` to `RoleEntrySchema` & `GroupManifestSchema`, extend `WorkerRegistry.assertRoleWorkerAllowed()` to validate candidate workers against `Role.data_policy` and task `network_scope`, and add `constraints.worker` / `constraints.network_scope` allowlist validation in `policy.ts`.
- [x] **P20.2 Dispatcher, Adapter & Agent Integration:** implement `Dispatcher.resolveWorkerForRun()`, update `CliWorkerAdapter` and fallback logic to use `ctx.resolvedWorkerId` with tighten-only network-scope enforcement, persist resolved worker metadata in SQLite/audit logs, and add optional `preferred_worker` / `network_scope` to `AgentDefinitionSchema`.
- [x] **P20.3 Fleet Capability & Placement Wiring:** expose per-role eligible workers and `effective_network_policy` in `AgentCapabilityProfile` and P13.7 `NodeCapabilitySnapshot` so multi-node placement matches worker availability (e.g. routing `kimi_code` to `mac-m5`).
- [x] **P20.4 Bulk Binding CLI & Web Dashboard UX:** add `kdk worker bind <worker_id> --role <id> | --group <id> [--default] [--unbind]` CLI command, REST endpoint (`POST /api/workers/:id/bind`) for batch worker-to-role/group binding, `allowed_workers`/`default_worker` in `/api/groups`, and Dashboard **Workers → Apply to Roles/Groups** bulk-binding panel.
- [x] **P20.5 Security & Regression Tests:** add unit & integration tests (promoted into `SECURITY_TEST_FILES`: `p20-role-multi-worker.test.ts` and `p20-fleet-and-bulk-bind.test.ts`) covering local+egress coexistence on `cloud_allowed` roles, hard rejection of `allow_egress` workers on `local_only` roles, `constraints.network_scope: 'local_only'` tightening, non-allowlisted worker rejection, network-safe fallback, P13.7 capability snapshots, bulk binding, and legacy single-`adapter`/`worker_id` backward compatibility.

**Acceptance:** a single `cloud_allowed` Role can execute on either a local Worker (`pi` + oMLX) or a network-enabled Worker (`kimi_code`) via Agent/Task selection or default policy, operators can batch-bind a Worker across an entire Role group in one step, and `local_only` boundaries can never be bypassed by selection or fallback.

---

## 11c. P21 — Portable Workflow Bundles (`WorkflowBundle`), `runtimeDependencies` Preflight & Web Dashboard Cross-User Sharing

**Status:** `Complete` (P21.1–P21.5 implemented and verified on `kdk-hub` on 2026-12-20; 80/80 security regression suites green).

**Goal:** Turn P15 Workflows from single-cluster JSON definitions into self-contained, portable, shareable delivery units (`.kdkwf` / `.kdkwf.tar.gz`) that bundle typed `runtimeDependencies`, custom tool scripts, and lockfiles; enable P13.7 preflight dependency diagnostics before execution; and allow users to safely export, sanitize, share, inspect, and import Workflow Bundles directly through the Web Dashboard Workflow Studio (`dispatcher/web/ui/views/workflows.ts`) as well as CLI and MCP.

### Architecture & Security Invariants

1. **Declarative Dependencies vs. Explicit Install Lifecycle:**
   - Execution (`start_workflow_run`) must remain strictly deterministic and non-mutating — never embed `apt`/`brew`/`pip` installation commands inside runtime workflow nodes.
   - Extend `WorkflowDefinitionV1` (`dispatcher/pro/workflow-definition.ts`) with an optional, backward-compatible `runtimeDependencies` contract (`WorkflowRuntimeDependenciesV1`) at workflow and stage level: `binaries[]`, `customTools[]` (with `sha256`), `pythonEnv` (`envId`, `manager: 'uv' | 'venv'`, `packages[]`), `fonts[]`, and `networkEgress[]` (`host`, `port`, `required`, `reason`).
   - All bundle-provisioned Python/Node environments must persist under `~/.kestreldock/envs/<envId>` (never `/tmp`).

2. **P13.7 Capability Probe Extensions & Fail-Closed Preflight:**
   - Extend `dispatcher/core/node-capability-probes.ts` with bounded allowlisted keys (preventing heartbeat bloat): `binary.<name>.available|version`, `custom_tool.<name>.available|sha256`, `runtime_env.python.<envId>.ready`, `font.cjk.available`, and `network.egress.internet`.
   - `validate_workflow(resolve_placement=true)` automatically compiles `runtimeDependencies` into P13.7 `hardRequirements` via `mergeNodeCapabilityRequirementSetsV1` and emits per-node `dependencyDiff` (`missingBinaries`, `missingCustomTools`, `missingPythonEnvs`, `suggestedRecipe`) so operators see exact gaps before any LLM stage runs.

3. **Zero-Leak Export & Untrusted-Bundle Import Quarantine (Cross-User Sharing Security):**
   - **Export Sanitization:** Exporting a bundle via Dashboard (`GET /api/workflows/:id/versions/:ver/bundle`) or CLI (`kdk workflow export`) runs `secret-hygiene.ts` scanning across the workflow definition and all bundled tool scripts (blocking accidental API keys/tokens), strips local host paths (`$HOME`, `/home/*`, `/Users/*`), and offers a default-on **"Sanitize node pins for cross-user sharing"** option that converts host-pinned `allowedNodes` to `placement.scope: 'fleet_portable'`.
   - **Import Quarantine & Review Gate:** Uploading a shared bundle (`POST /api/workflows/bundles/inspect`) enforces strict archive safety (max 10 MB, tar/zip path-traversal rejection, symlink rejection, SHA-256 integrity verification) and **never executes any script or auto-publishes**. The Dashboard Import Wizard requires explicit human review of:
     - SVG DAG preview & `networkEgress` declarations;
     - Full source code viewer (and diff if overwriting/namespacing) for every bundled `custom_tool`;
     - Target-node P13.7 `dependencyDiff` preflight & conflict policy (`rename_id` / `bump_version` / `skip`);
     - Explicit confirmation before privileged OS package recipes (`linux_apt` / `darwin_brew`) or remote node tool registration.
   - Imported workflows always land in `draft` state (requiring `validate` → `publish`).

### Work Items

- [x] **P21.1 `WorkflowRuntimeDependenciesV1` & `WorkflowBundleManifestV1` Contracts:** extend `dispatcher/pro/workflow-definition.ts` with optional `runtimeDependencies` schema validation; add `dispatcher/pro/workflow-bundle.ts` implementing `.kdkwf` manifest schema (`WorkflowBundleManifestV1`), SHA-256 digest verification, archive traversal/symlink guards, and `secret-hygiene.ts` export sanitizer.
- [x] **P21.2 P13.7 Capability Probes & Preflight `dependencyDiff`:** extend `dispatcher/core/node-capability-probes.ts` to probe allowlisted binaries, registered `custom_tool.*` (with SHA-256), persistent `runtime_env.python.*`, CJK fonts, and egress status; wire `runtimeDependencies` → P13.7 `hardRequirements` compilation and `dependencyDiff` reporting into `validate_workflow`.
- [x] **P21.3 Bundle Packager & Installer Engine (CLI + MCP):** implement `export_workflow_bundle`, `inspect_workflow_bundle`, `install_workflow_bundle`, and `uninstall_workflow_bundle` MCP tools plus `kdk workflow export|install|uninstall [--target-node <id>] [--dry-run] [--sanitize]` CLI commands with persistent `~/.kestreldock/envs/<envId>` provisioning, custom-tool namespace collision handling, probe refresh, and rollback on failure.
- [x] **P21.4 Web Dashboard Workflow Studio Export/Import & Sharing UX:** add REST endpoints (`GET /api/workflows/:id/versions/:version/bundle`, `POST /api/workflows/bundles/inspect`, `POST /api/workflows/bundles/import`) in `dispatcher/web/server.ts` and upgrade `dispatcher/web/ui/views/workflows.ts` with **Export Bundle (.kdkwf.tar.gz)** (with cross-user sanitization toggle) and a 3-step **Import Bundle Wizard** (1. Integrity + SVG DAG + bundled tool code & egress review; 2. Fleet node `dependencyDiff` preflight; 3. Conflict resolution + staged draft install).
- [x] **P21.5 Security, Portability & E2E Regression Tests:** add unit & integration suites (`tests/unit/p21-workflow-bundle.test.ts`, `tests/integration/p21-dashboard-bundle-share.test.ts`, promoted into security regression gates) covering tar/zip-slip & symlink rejection, SHA-256 tamper rejection, secret-leak blocking on export, zero-execution during inspect, P13.7 `dependencyDiff` accuracy, and cross-user Dashboard export → sanitize → import → validate → draft lifecycle.

**Acceptance:** an operator can export a multi-node workflow (such as `topic-to-narrated-video`) with its custom tools and Python dependency manifest from the Web Dashboard as a sanitized `.kdkwf.tar.gz` bundle, share it with another KestrelDock user, and have the recipient inspect bundled tool code, see exact per-node missing dependencies via P13.7 preflight, install dependencies cleanly without touching KestrelDock source code, and activate the workflow on their own fleet.

---

## 11d. P22 — Resilient Multi-Key Model Pools, Active/Passive Model Probing, Fallback Chains & Loopback Proxy for `pi_worker`

**Status:** `Complete` (P22.1–P22.6 implemented and verified on 2026-12-21 on `v0.7.1 / d8089f4+` baseline).

**Goal:** Enable lightweight / GPU-less compute nodes (e.g., cloud VPS nodes) to run full multi-turn Agent roles using free or rate-limited OpenAI-compatible cloud APIs (such as NVIDIA NIM, Groq, OpenRouter, Cerebras, SiliconFlow) alongside local inference backends, with multi-API-key rotation and independent cooldowns, explicit per-model enable/disable governance, quota-safe active + passive model probing (including Function Calling compatibility), ordered cross-provider fallback chains, and an internal `127.0.0.1` Loopback Model Router Proxy so `pi_worker` subprocesses can launch with zero internal model config, zero on-disk cloud API keys, intact `no_net` OS sandboxing, and mid-run transparent failover.

### Architecture & Security Invariants

1. **Two-Tier Resilient Model Routing (`~/.kestreldock/backends.yaml` Backward-Compatible Extension):**
   - **Level 1 — Per-Backend Multi-Key Pool (`api_keys[]`):**
     - Extend `UserBackendEntrySchema` (`dispatcher/core/backend-store.ts`) with optional `api_keys[]` (`id`, `label`, `api_key` / `api_key_env`, `enabled`, optional `rpm_limit`), `key_strategy: 'round_robin' | 'failover'`, and vendor compatibility flags `compat: { send_chat_template_kwargs?: boolean; send_response_format?: boolean }` (defaulting `send_chat_template_kwargs: false` for non-local `openai_compat` endpoints to prevent `400 Bad Request` on strict cloud APIs).
     - Legacy single `api_key` / `api_key_env` configs continue to work identically as a single-entry key pool.
     - Every configured key is automatically registered with `secret-hygiene.ts` for log/event/UI redaction and never returned in plaintext via REST/MCP.
   - **Level 2 — Per-Capability Ordered Fallback Chain (`fallbacks[]`):**
     - Extend `UserCapabilityBindingSchema` with optional `fallbacks?: Array<{ backend: string; model_id: string; reasoning_mode?: ReasoningMode; max_context_tokens?: number; max_output_tokens?: number }>`.
     - Maintain per-key and per-`(backend, model_id)` circuit/cooldown state (`closed` | `open` | `half_open`):
       - `429 Too Many Requests`: honor `Retry-After` header (or exponential backoff `30s -> 60s -> 300s`), cool down only the affected key, and immediately retry the next healthy key on the same backend before falling back to the next model candidate.
       - `401`/`403` (revoked/invalid key) or `402` (quota exhausted): long cooldown (e.g., 30 min) on that key, immediately switch key or fallback model.
       - `404` (model unavailable) / `5xx` / timeout / network error: short circuit-breaker cooldown on `(backend, model_id)` and immediately fail over to the next candidate in `fallbacks[]`.
       - Non-retryable `400` payload errors do not blindly burn all keys (except context-length overflow when a fallback candidate advertises a larger `max_context_tokens`).

2. **Explicit Model Enable/Disable Governance & Quota-Safe Hybrid Probing:**
   - Extend each backend entry with an explicit `models[]` catalog (`id`, `enabled`, `priority`, optional `supports_tools`, `max_context_tokens`, `max_output_tokens`) and `probe` settings (`enabled`, `interval_seconds`, `skip_if_recently_used_sec`, `check_tool_calling`).
   - **Discovery vs. Active Probing Separation:** `GET /v1/models` is used only for catalog discovery in the UI/CLI; KestrelDock must **never** auto-probe all 100+ discovered vendor models on a timer.
   - **Active Model Probe:** Runs only on explicitly `enabled: true` models (on-demand via Dashboard/CLI or low-frequency background timer that automatically skips any model with successful real traffic within `skip_if_recently_used_sec`). Executes a minimal `chat/completions` probe (`max_tokens: 1..8`, bounded 8–10s timeout) plus an optional one-time dummy `tools` probe to record `supports_tools: boolean`, `status` (`healthy | rate_limited | auth_error | quota_exhausted | unavailable | timeout | disabled | untested`), and `latency_ms`.
   - **Passive Health Tracking:** Every live inference call updates key/model health, latency, consecutive error counts, and cooldown timestamps in real time.
   - **Hot Enable/Disable:** Toggling a model or key to `enabled: false` immediately excludes it from future routing and active probes without requiring a daemon restart.

3. **Strict `data_policy` & Trust-Zone Boundary (Zero Silent Cloud Exfiltration):**
   - Fallback candidate selection always filters against the Role's effective `data_policy` (`local_only` vs `cloud_allowed`) and task `constraints.network_scope`.
   - A `local_only` Role (or a `cloud_allowed` Role tightened to `network_scope: 'local_only'`) may fail over **only** across `is_local: true` candidates and must never spill over to a cloud backend on error.

4. **Sandboxed `127.0.0.1` Loopback Model Router Proxy for `pi_worker` (Zero Internal Config & Intact `no_net` Isolation):**
   - `PiWorkerAdapter` (`dispatcher/adapters/pi-worker.ts`) already launches `pi` with zero dependency on `~/.pi/agent` via run-scoped `models.json` + `--provider kestreldock --model ...`. However, pointing `models.json` directly at a cloud HTTPS URL fails inside `readonly_no_net` / `workspace_write_no_net` OS sandboxes (`bwrap --unshare-net` / macOS Seatbelt `(deny network-outbound)`) and prevents mid-run key/model failover.
   - Introduce an in-process **Loopback Model Router Proxy** bound exclusively to `127.0.0.1:<ephemeralPort>` with a per-run cryptographically random Bearer token (`timingSafeEqual` verified, scoped to that run's resolved Role/Capability/DataPolicy):
     - Ephemeral `runs/<run_id>/pi-agent/models.json` contains **only** `http://127.0.0.1:<proxyPort>/v1` and the short-lived per-run token — **real cloud API keys never touch disk or enter the sandboxed subprocess**.
     - `pi_worker` stays inside strict `no_net` + `allowLoopbackPort: <proxyPort>` OS sandboxing (no arbitrary internet egress from worker shell/tools).
     - Mid-run `429`/`5xx` errors on turn N are transparently handled by the proxy (rotating keys or switching to a fallback model with provider-specific field sanitization such as stripping `reasoning_content`) without restarting the `pi` subprocess.

5. **Observability & Fleet Federation Synergy:**
   - Emit sanitized `backend_failover` events into `events.jsonl` (trigger error class, failed key/model label, selected fallback `backend`/`model_id`, latency) so multi-turn Agent runs remain fully auditable.
   - Aggregate pool availability into `NodeWorkerHealthProfile` (`/info`): when all enabled keys/models for a capability on one node are open/exhausted, that node reports `degraded`/`not_ready` so Hub `target_node: "auto"` routing automatically shifts new tasks to peers with remaining quota.

### Work Items

- [x] **P22.1 Multi-Key Pool, Model Catalog & Fallback Schema (`dispatcher/core/backend-store.ts`, `dispatcher/core/types.ts`):** extend `UserBackendEntrySchema` and `UserCapabilityBindingSchema` with backward-compatible `api_keys[]`, `key_strategy`, `compat`, `models[]` (`enabled`, `priority`, `supports_tools`), `probe` config, and capability `fallbacks[]`; register all keys with `secret-hygiene.ts`, expose masked public views, and preserve 100% compatibility with single-key `backends.yaml`.
- [x] **P22.2 Error Classifier & Two-Tier `ResilientBackendRouter` (`dispatcher/backends/openai-compat.ts`, `dispatcher/backends/resilient-router.ts`, `dispatcher/backends/index.ts`):** add structured `BackendHttpError` (status code, `retryAfterMs`, classified failover kind); respect `compat.send_chat_template_kwargs` / `send_response_format`; implement `ResilientBackendRouter` with Level-1 per-key rotation/cooldown, Level-2 `(backend, model_id)` fallback chain + circuit breaker, strict `data_policy` candidate filtering, multi-turn message sanitization across providers, and `backend_failover` event callbacks.
- [x] **P22.3 Hybrid Active/Passive Model Prober & Health Aggregator (`dispatcher/backends/model-prober.ts`, `dispatcher/core/dispatcher.ts`):** implement lightweight `chat/completions` + optional `tools` capability active probe restricted strictly to `enabled: true` models; wire passive health updates on live requests and quota-safe periodic background probing (`skip_if_recently_used_sec`); support hot enable/disable toggling and propagate pool readiness into `buildNodeWorkerHealthProfile()`.
- [x] **P22.4 Authenticated `127.0.0.1` Loopback Model Router Proxy & `pi_worker` Integration (`dispatcher/backends/loopback-proxy.ts`, `dispatcher/adapters/pi-worker.ts`):** implement a run-scoped localhost OpenAI-compatible proxy (`POST /v1/chat/completions`, `GET /v1/models`) forwarding to `ResilientBackendRouter` with per-run Bearer auth and automatic teardown on task completion/shutdown; wire `PiWorkerAdapter` to route through the proxy with `allowLoopbackPort`, keeping real API keys off disk and preserving strict `no_net` OS sandboxing for cloud-backed `pi_worker` runs.
- [x] **P22.5 REST API, CLI & Web Dashboard Control Plane (`dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `dispatcher/cli/index.ts`):** add platform-operator-guarded REST endpoints (`GET /api/backends/health`, `POST /api/backends/:name/models/probe`, `PATCH /api/backends/:name/models/:modelId`, `PATCH /api/backends/:name/keys/:keyId`) and CLI commands (`kdk backends probe`, `kdk backends model enable|disable`); upgrade Dashboard **Models & API Keys** view with multi-key pool editor (masked keys + live cooldown state), discovered-model enable/disable checklist, single/batch **Probe Enabled Models** action with status/latency/`supports_tools` badges, and ordered fallback-chain editor.
- [x] **P22.6 Security, Failover & Sandbox Regression Tests (`tests/unit/p22-resilient-router.test.ts`, `tests/integration/p22-probing-and-pi-proxy.test.ts`):** promote both suites into `SECURITY_TEST_FILES` covering 429 `Retry-After` key rotation, 401/403/402 key quarantine, cross-provider fallback failover, `local_only` zero-cloud-leak enforcement, disabled model/key exclusion, active probe quota-skip & `supports_tools` detection, vendor `compat` parameter suppression, and `pi_worker` loopback proxy auth + zero-key-on-disk + mid-run failover.

**Acceptance:** a GPU-less VPS node configured with multiple free/rate-limited cloud API keys (e.g., NVIDIA NIM + Groq + OpenRouter) can enable/disable specific models in Dashboard or YAML, actively probe enabled models (including tool-calling support) without wasting quota on unused models, execute both `generic_agent` and sandboxed `pi_worker` roles (with zero internal `pi` config and zero real keys written to disk), transparently rotate keys on `429` and switch to fallback models on `5xx`/exhaustion while emitting `backend_failover` audit events and strictly respecting `local_only` boundaries.

---

## 11e. P23 — Windows Platform Parity, Native Sandboxing (`windows_restricted`), Runtime Fixes & Live `allen-winpad` Validation

**Status:** Complete — 2026-12-21 (live-verified on `allen-winpad`, `win32/x64`, Windows 11 `10.0.26300`, Intel i7-1180G7 8C / 16 GB, Tailscale `100.84.233.90:8790`, no Docker daemon).

**Goal:** Deliver first-class Windows compute-node support and fulfill the Windows portion of P13.1 with real-hardware validation on `allen-winpad`. Fix Windows runtime/probe bugs discovered during live federation onboarding, implement an honest, fail-closed Windows platform & native sandbox provider (`windows_restricted`) alongside `docker`, harden Windows path/junction confinement, and publish an evidence-backed cross-platform sandbox capability matrix.

### Architecture & Security Invariants

1. **Honest, layered Windows sandboxing (never over-claim isolation):**
   - Windows hosts without Docker Desktop/Engine cannot rely on Linux namespaces or macOS Seatbelt. KestrelDock therefore provides a two-tier Windows sandbox strategy:
     - **`windows_restricted` (native zero-dependency default for Windows nodes without Docker):** enforces canonical disjoint workspace/runDir validation, NTFS Junction/Symlink rejection, per-run isolated temp directory (`TMP`/`TEMP`/`TMPDIR`) with guaranteed cleanup, credential-sanitized environment, and a **Windows Job Object** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + active process/memory caps) so timed-out or cancelled workers never leak orphaned child processes. For `readonly_local_only`, enforces workdir write protection / post-run integrity verification while restricting writes to `runDir` and `sandboxTmpDir`. Its `sandboxType` explicitly reports `windows_job_restricted_host_net:<profile>` (never falsely claiming `network_none`).
     - **`docker` (strong filesystem + `--network none` isolation when Docker daemon is available):** uses `DockerSandboxProvider`; if configured on a node without a healthy Docker daemon (such as `allen-winpad`), `wrapCommand()` **fails closed** and refuses to silently downgrade to `windows_restricted` or `none`.
     - **`none`:** explicit unsandboxed opt-in (`sandboxed: false`, `sandboxType: "none"`).
   - Do not require Administrator elevation or Windows Developer Mode for normal operation or unit tests (use NTFS Directory Junctions for symlink/reparse-point regression tests where standard user privileges suffice).
2. **Windows shell quoting & UTF-8 integrity:**
   - `shell_exec` on `win32` must execute commands without corrupting quoted arguments (e.g., `node -e "..."`, `findstr "..."`) and normalize console output to UTF-8 so non-ASCII locales (such as Chinese Windows CP936/GBK) produce clean, readable logs and artifacts.
3. **Accurate Windows capability & resource probes:**
   - `binary.<name>.available` probes must resolve Windows `PATHEXT` (`.exe`, `.cmd`, `.bat`, `.com`) rather than POSIX-only bare filenames + `X_OK`, and must distinguish real Python executables from 0-byte Microsoft Store `WindowsApps` stubs.
   - `font.cjk.available` must detect standard Windows CJK fonts (`msyh.ttc`, `simsun.ttc`, `simhei.ttf`, `Deng.ttf`).
   - `sandbox-paths.ts` must normalize Windows drive-letter casing (`C:\` vs `c:\`) in `containsPath()` overlap checks and reject both final and ancestor symlinks/NTFS junctions.
4. **Cross-platform sandbox boundary matrix (target state):**

| Provider | Platform | Filesystem Boundary | Process Tree Cleanup | Network Isolation | External Requirement |
|---|---|---|---|---|---|
| 2026-12-28 | P43 Chat Thread ↔ Execution Session Linkage (Plan B) | Added `session_id` and `deleted_at` columns on `agent_chat_thread_meta` with tombstone upsert on `deleteChatThread`; `appendChatMessage` returns non-persisted `id: 0` record for tombstoned threads and `sendChatMessage` rejects tombstoned sends (`chat_thread_deleted`) preventing ghost thread resurrection. Added `ChatSessionSyncService` with deterministic `cht_<sha256>` dedicated execution session (`client_id: 'web_chat'`, `tags: ['chat_thread']`) per chat thread, central task assignment in `TaskExecutionEngine` via `ensureChatThreadSession` for all tasks carrying `auditContext.chatThreadId` (parent, subagent children, proposal children, synthesis) and exact `chatThreadId` task rebind + empty `auto_%` shell pruning. Added bidirectional rename/archive/project sync (`updateThread` → session, `Dispatcher.updateSession`/`onSessionUpdated` and promote route → thread meta direct repo write with zero recursion). Added graded thread deletion (`chat_only` default cancels background tasks & tombstones chat only; `cleanup`/`all` pre-check blockers then attach exact `chatThreadId` tasks into dedicated session and reuse `SessionDeletionService` quarantine/`cleanup`/`all` semantics so shared `auto_day` sibling tasks/files stay intact; `all` enforces exact `confirm_title` match). Added endpoints `GET .../deletion-preview`, `POST .../cancel-tasks`, extended `DELETE .../threads/:id?mode=...&confirm_title=...`; `SessionDetailPanel` shows `同时删除左侧栏关联的聊天记录` checkbox (`include_chat=1` on `/api/sessions/:id` DELETE) with `linked_chat_thread_id` in session deletion preview. UI upgraded left delete modal to 3-mode radio with blockers warning and cancel-tasks button. Three suites added to `SECURITY_TEST_FILES`. | `npm run typecheck`, `npm run build`, `npm test` (1261 pass / 0 fail / 6 skips), `npm run test:security` (1004 pass / 0 fail / 5 skips), `npm run test:runner` (16/16), real Chrome CDP E2E on local `kdk web` (bidirectional rename/archive sync, shared `auto_day` isolated cleanup, `all` title gate, session `include_chat` deletion). | Pre-P42 tasks without `chatThreadId` are never auto-attributed/cleaned (explicitly surfaced in preview note); local merge only (push on operator request). |
| 2026-12-28 | Sidebar conversation management menu (ChatGPT/Claude/Gemini style) | Added `⋯` context-menu button on each sidebar conversation row (Portal popover with viewport edge clamping, click-outside/Escape dismissal) with actions: inline rename (Enter/blur commit, Escape cancel), archive/unarchive with `对话 / 已归档` tab switcher and archived-only API query, link/unlink existing project (badge shown on item; messages default to linked project workspace when composer workspace not explicitly chosen), convert thread to a new attached KestrelDock project (name + directory modal with validation errors surfaced), and confirmed delete (confirmation modal replacing one-click delete). Added SQLite `agent_chat_thread_meta` table (`title_override`, `archived`, `project_id`, `last_workspace`, `archived_at`), `PATCH /api/agent-chat/threads/:id`, archived query filter on `GET /api/agent-chat/threads`, tenant ownership checks on PATCH, and cascade cleanup of thread meta on delete. Pure model `web/src/lib/chat-thread-menu.ts` and `ThreadRowItem.tsx`. Two suites added to `SECURITY_TEST_FILES`. | `npm run typecheck`, `npm run build`, full `npm test` (1252 pass / 0 fail / 6 skips), `npm run test:security` (995 pass / 0 fail / 5 skips), `npm run test:runner` (16/16), real Chrome CDP E2E. | Local merge; push to GitHub on operator request. |
| 2026-12-28 | `tool_worker` fine-grained read-only auto-execution in `auto_review` | Replaced coarse Role `write_access` gate for `tool_worker` Roles (like `general/tool_runner`) with per-invocation `inputs.tool` resolution (`resolveEffectiveToolWorkerTool` matching `tool-worker.ts` default `repo_snapshot`/`rg_search`): pure local read-only deterministic tools (`AUTO_READ_ONLY_TOOL_WORKER_TOOLS` in `policy.ts`, excluding `shell_exec` and `MUTATING_DETERMINISTIC_TOOLS` and verified against Role `tools`) auto-execute under `auto_review` with `inputs.tool` pinned in child/proposal payloads. `shell_exec` and mutating tools still require confirmation under `auto_review` (run immediately under `auto_all`). Proposal cards display the reviewed `inputs.tool` and exact shell command (`formatSubagentToolSummary`). `tool_worker` delegations route through core child dispatch (`dispatchChildTaskFn`, same channel as proposal-approved items and governed by `policy.ts` tool/shell admission checks) instead of Pro `permissionScope.allowedTools` workspace-tool string inheritance which falsely escalated disjoint tool namespaces with `inheritance:allowed_tools_widened`; model subagents keep Pro contract delegation. Updated design spec §4.1. | Full `npm test`, `npm run test:security`, unit/VM suites, and Computer Use real-model browser check. | Local merge only (not pushed). |
| 2026-12-28 | P42 Live Browser & Long-Task Fixes (Computer Use real-model testing) | Fixed premature proposal synthesis caused by treating single-attempt `role.timeout_seconds` as total timeout across retries: `computeSubagentRunTimeoutMs` budgets `(max_retries+1) × timeout_seconds + margin` (capped 60 min), synthesis uses same budget, extended-timeout children are cancelled via `cancelTask` and flagged `wait_timed_out`/`timed_out` so a `completed` proposal never leaves `running` items; synthesis failure marks proposal failed. Fixed `delegation-runtime.ts` overwriting `agentSpec` `validated.dataPolicy` so explicit `local_only` specs auto-run even with `allow_cloud_for_builtin_roles: true`; `delegate_subtask` now returns `instanceId` and bounded tool output includes `instance_id`; proposal items for registered agents use concise role names. Dashboard: auto-scroll `.conv-scroll` to bottom on thread/message/proposal transitions, proposal action buttons moved into card header, task briefs clamped to 2 lines with expand toggle, polling falls back to item-level non-terminal `run_status` (`shouldPollSubagentProposals`). Delegation tool description warns against expanding into `.worktrees` and unverified `checked_files` paths. New `unit/subagent-proposal-wait.test.js` added to `SECURITY_TEST_FILES`. | `npm run typecheck`, `npm run build`, full `npm test` (1243 pass / 0 fail / 6 skips), `npm run test:security` (986 pass / 0 fail / 5 skips), `npm run test:runner` (16/16), plus Computer Use real-model Chrome re-verification. | Local merge only (not pushed to GitHub). |
| 2026-12-28 | P42 Dynamic Runtime Subagents & Context Governance (`P42.1`–`P42.4`) | Added SQLite `subagent_instances` and `subagent_proposals` stores and `AgentRegistry` ephemeral resolver (`source: 'ephemeral_instance'`, `chat_exposure: 'subagent'`, zero `listAgents()` pollution and no L1 `soul` override); bounded `delegate_subtask` result envelope (`summarizeDelegationResultForTool` ≤ 6,000 chars) and batched stale tool output folding (`foldStaleToolMessages`); extended `delegate_subtask` with tighten-only `agent_spec` and thread-scoped `instance_id` under `subagent_policy` (`auto_review`/`always_ask`/`auto_all`); durable confirmation proposals with atomic `claimForDecision`, bounded async child fan-out and non-delegating synthesis run, `inline`/`cancel` decisions, startup sweep of interrupted `running` proposals, and chat-thread cascade deletion; wired `/api/agent-chat/subagent-proposals*` endpoints, `subagent_policy` into Agent config API/overlay/form, `auto_review` intent directive, and Dashboard `SubagentProposalCard` with `activeThreadIdRef`-guarded polling. 7 new suites added to `SECURITY_TEST_FILES`. | `npm run typecheck`, full `npm test` (1237 pass / 0 fail / 6 skips, repeated green runs), `npm run test:security` (980 pass / 0 fail / 5 skips), `npm run test:runner` (16/16), independent whole-branch review with Critical/Important TDD fix pass, and real Chrome CDP E2E on local `kdk web` (card render, policy select, cancel persistence, thread-switch race guard, cascade cleanup). | Pushed to GitHub only on explicit operator request; reviewer minors deferred in SDD ledger (direct local `sa_` dispatch not thread-checked outside delegation tool, proposal `inputs` JSON uncapped, error-code oracle nuance). |
| P43 Chat Thread ↔ Execution Session Linkage (Plan B) | `Complete` (2026-12-28 merged into local `main`; 1:1 dedicated `cht_` session binding via `chatThreadId`, bidirectional rename/archive/project sync, tombstone anti-resurrection, graded `chat_only`/`cleanup`/`all` deletion reusing `SessionDeletionService` on exact `chatThreadId` tasks without touching shared `auto_day` siblings, `SessionDetailPanel` include-chat option; `npm test` 1261 pass / 0 fail, `test:security` 1004 pass / 0 fail, real Chrome E2E green) |
| `macos_seatbelt` | macOS | Kernel Seatbelt (RO/RW allowlist) | Process group kill | Loopback-only (`no_net`) | Built-in `/usr/bin/sandbox-exec` |
| `linux_bwrap` | Linux | Mount namespace (RO/RW bind) | PID namespace + kill | `--unshare-net` (`worktree`/`test`); host net (`readonly`, P13.1 open) | `bwrap` + userns |
| `windows_restricted` | Windows | Canonical path + Junction block + per-run temp + RO workdir guard | Windows Job Object (`KILL_ON_JOB_CLOSE`) | Host network (explicitly reported in `sandboxType`) | None (native Win32/PowerShell) |
| `docker` | Linux / macOS / Windows | Container rootfs RO + bind mounts + bounded tmpfs | Container `--rm --init` | `--network none` | Running Docker daemon (fail-closed if absent) |
| `none` | Any | Unsandboxed (`sandboxed: false`) | Process kill | Host network | None |

### Work Items

- [x] **P23.1 Windows Runtime, Shell Quoting/UTF-8 & Capability Probe Parity (`dispatcher/adapters/tool-worker.ts`, `dispatcher/core/custom-tools.ts`, `dispatcher/core/node-capability-probes.ts`, `dispatcher/core/resource-profile.ts`, `dispatcher/core/secret-hygiene.ts`):** fixed `win32` `shell_exec` quoting (`cmd.exe /d /s /c "chcp 65001>nul 2>nul & ..."` with `windowsVerbatimArguments: true` + `taskkill /T /F` timeout tree-kill + `PYTHONUTF8=1`); added `PATHEXT`-aware binary detection + 0-byte `Microsoft\WindowsApps` stub rejection + `python` fallback & Git for Windows semver normalization; added Windows CJK font paths under `%WINDIR%\Fonts`; added non-blocking `os.cpus()` utilization sampling for Windows while keeping `load_average_*` strictly `null`.
- [x] **P23.2 Windows Path Confinement, Case/Drive Normalization & Junction Hardening (`dispatcher/platforms/sandbox-paths.ts`, `tests/unit/sandbox-paths.test.ts`):** normalized Windows drive letters, separators, `\\?\` prefixes, and case-insensitive containment in `containsPath()`; added `ancestor_symlink` validation alongside `final_symlink` rejection (handling both POSIX symlinks and NTFS Directory Junctions without admin privileges); enabled and verified native `win32` junction & drive-case overlap tests on `allen-winpad`.
- [x] **P23.3 Windows Platform Provider & Native `windows_restricted` Sandbox (`dispatcher/platforms/windows.ts`, `dispatcher/platforms/index.ts`, `dispatcher/core/config.ts`, `dispatcher/core/device-identity.ts`, `dispatcher/config/profiles/windows-generic.yaml`):** extended `ProfileSchema` with `os: 'windows'` and `sandbox_provider: 'windows_restricted'`; auto-selected `windows-generic` on `win32`; implemented `WindowsRestrictedSandboxProvider` (Win32 `CreateJobObjectW` + `CREATE_SUSPENDED` + `STARTF_USESTDHANDLES` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, isolated per-run temp dir with retry cleanup, credential-sanitized env, `readonly_local_only` mutation guard exiting `126`, honest `windows_job_restricted_host_net:<profile>` reporting) and `WindowsPlatformProvider`; preserved strict fail-closed behavior for `docker`.
- [x] **P23.4 Windows Background Service & Firewall Lifecycle Helper (`scripts/windows/install-service.ps1`, `docs/user/multi-node-federation.md`, `docs/user/getting-started.md`):** delivered `scripts/windows/install-service.ps1` (`install|start|stop|status|uninstall`, per-user `AtLogOn` hidden Scheduled Task, Tailscale IPv4 auto-detection, log redirection under `~/.kestreldock/logs/`, and opt-in Tailscale `100.64.0.0/10` Windows Firewall helper) and updated federation & getting-started docs.
- [x] **P23.5 Live Hardware Validation on `allen-winpad` & Published Capability Matrix (`docs/dev/architecture.md`, `docs/dev/sandboxes-and-platforms.md`, `docs/dev/roadmap.md`):** validated live on `allen-winpad` (`100.84.233.90:8790`, Windows 11 `10.0.26300`, Node `v24.14.0`, Git `2.53.0.windows.1`, Python `3.11.9`, no Docker daemon): 23/23 native `win32` tests passed (0 skipped, 0 failed) covering quoted UTF-8 Chinese `shell_exec`, accurate `binary.node`/`binary.git`/`binary.uv`/`font.cjk` probes & 0-byte WindowsApps `python3.exe` stub rejection, NTFS Junction & drive-case overlap rejection, Win32 Job Object grandchild tree-kill + RO workdir violation exit `126` + temp cleanup, `docker` fail-closed refusal, and `install-service.ps1 -DryRun` Tailscale IP detection; updated P13.1 Windows checklist items and published the live-verified matrix in `docs/dev/sandboxes-and-platforms.md`.
- [x] **P23.6 Windows Security & Cross-Platform Regression Tests (`tests/unit/windows-sandbox.test.ts`, `tests/unit/windows-probes.test.ts`, `scripts/run-tests.mjs`):** added unit and native `win32` regression suites and promoted both into `SECURITY_TEST_FILES` (87 security regression files).

**Acceptance:** `allen-winpad` runs KestrelDock with accurate capability probes (`binary.node`, `binary.git`, `font.cjk` verified live), clean quoted/UTF-8 `shell_exec`, hardened Windows path/junction confinement, and a verified `windows_restricted` Job Object sandbox that honestly reports its isolation boundary while keeping `docker` strictly fail-closed when unavailable. All unit, security, and `allen-winpad` live validation checks pass.

---

## 11f. P24 — Adaptive Role-Readiness Workflow Placement & Federated Workflow Tool Collaboration (`sync-tools` / `pull-tool`)

**Status:** Complete — 2026-12-22 (`P24.1`–`P24.5` implemented, security-gated, and verified).

**Goal:** Eliminate rigid single-node workflow pinning and false `degraded` backend rejections on heterogeneous fleets (such as `tokyo-vps` running cloud NIM inference while an unbound `local_primary` backend is offline, paired with `kdk-hub` handling heavy media rendering), and establish a safe, auditable, Hub-centered bidirectional custom-tool collaboration loop (`fleet-readiness` → Hub-to-node `sync-tools` → node-to-Hub `pull-tool` & version promotion).

### Architecture & Security Invariants

1. **Preserve legacy monitoring telemetry while separating bound-backend scheduling readiness:**
   - `NodeWorkerHealthProfile.backend_summary.state` and top-level `state` remain backward-compatible (`degraded` when any configured backend is offline so operators still see partial outages).
   - Add `backend_summary.active_state` (`'ready' | 'degraded' | 'unavailable' | 'not_required'`) plus `bound_configured` / `bound_ready` / `bound_unavailable`, computed strictly over backends actually bound by enabled roles' `capabilityBindings`.
   - Register and emit P13.7 keys `backend.summary.active_health` and `backend.summary.ready_count` alongside `backend.summary.health`.
2. **Role-readiness-first placement (never hardcode a hostname when a role/capability suffices):**
   - Support direct `roleId` on `WorkflowNodeDefinitionV1` `agent` stages (alongside `agentId`) and `placement.roleReadinessPolicy: 'auto' | 'required' | 'off'` (default `'auto'`).
   - `resolveWorkflowPlacementV1` automatically injects `worker.role.<normalized_role>.readiness == "ready"` for resolved `agent` stages and `worker.role.general_tool_runner.readiness == "ready"` plus `tool.custom.<name>.available == true` for `worker_tool` (`custom_tool_run`) stages, while emitting `missingRoles` and an explicit `backendSummaryHint` whenever a candidate fails legacy `backend.summary.health == "ready"` while `backend.summary.active_health == "ready"`.
3. **Hub as Single Source of Truth with explicit, secret-scanned, SHA-256-verified tool collaboration:**
   - Federated nodes remain stateless workers for workflow definitions; Hub owns versioning, placement preflight, and audit history.
   - **Downward sync (`sync-tools`):** Hub compares its local tool SHA-256 against each target node's P13.7 `tool.custom.<name>.sha256`, skips already-matching nodes, rejects tools containing secrets or unsafe shell patterns (`assertSafeShellCommand` + `redactSensitiveText`), dispatches `custom_tool_create` only for missing/mismatched tools (with platform-operator guard + `dryRun` preview), and refreshes node capability snapshots afterward.
   - **Upward pull & promotion (`pull-tool`):** Read-only `custom_tool_get` (`read` permission tier) fetches a tool developed/tested on a remote node, runs safety/secret checks and SHA-256 diff in `dryRun` quarantine preview before writing locally to Hub, and optionally bumps a new workflow draft/published version with pinned `runtimeDependencies.customTools[].sha256` so all other nodes immediately surface the version diff in Fleet Readiness.

### Work Items

- [x] **P24.1 Bound-Backend Active Health Summary & Adaptive Role-Readiness Placement (`dispatcher/core/worker-health.ts`, `dispatcher/core/types.ts`, `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-sources.ts`, `dispatcher/pro/workflow-definition.ts`, `dispatcher/pro/workflow-platform-engine.ts`, `dispatcher/core/workflow-platform-hook.ts`, `dispatcher/core/workflow-coordinator.ts`):** add `active_state`/`bound_*` to `backend_summary`; register and emit `backend.summary.active_health` & `backend.summary.ready_count`; add optional `node.roleId`, `placement.roleReadinessPolicy`, automatic role-readiness & `custom_tool_run` capability compilation, `missingRoles`/`backendSummaryHint` in `dependencyDiff`, and `stageRoleBindings` resolution in `WorkflowPlatformCoordinator`.
- [x] **P24.2 Read-Only `custom_tool_get`, Fleet Readiness Matrix & Hub → Node `sync-tools` (`dispatcher/core/policy.ts`, `dispatcher/core/custom-tools.ts`, `dispatcher/adapters/tool-worker.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`):** add `custom_tool_get` (`read` tier, SHA-256 + metadata + source); implement `getWorkflowFleetReadiness()` (per-node eligible/blocked stages, missing/mismatched tools, binaries, roles, `allStagesCoveredByFleet`) and `syncWorkflowToolsToNodes()` (platform-operator guarded, secret-scanned, SHA-256 incremental diff, `dryRun` plan, remote `custom_tool_create` dispatch, post-sync `probeNode` refresh, optional `syncToNodes` hook in `installWorkflowBundle`).
- [x] **P24.3 Node → Hub Collaborative Tool Pull & Workflow Version Promotion (`dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`):** implement `pullCustomToolFromNode()` using remote `custom_tool_get`, safety/secret screening, `dryRun` quarantine diff, local Hub syntax-checked registration, optional `attachToWorkflow` (auto semver patch bump, `runtimeDependencies.customTools[].sha256` pinning, optional validate+publish), and catalog audit events (`tools_synced`, `tool_pulled`).
- [x] **P24.4 CLI, MCP, Web REST API & Dashboard Workflow Studio Integration (`dispatcher/cli/index.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/mcp-tool-groups.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui/views/workflows.ts`):** add `kdk workflow fleet-readiness|sync-tools|pull-tool`; add `get_workflow_fleet_readiness`, `sync_workflow_tools`, and `pull_workflow_tool_from_node` to `MCP_TOOL_GROUPS.workflow`; add `/api/workflows/:id/fleet-readiness`, `/api/workflows/:id/sync-tools`, and `/api/workflows/tools/pull`; add Workflow Studio **Fleet Readiness & Tool Collaboration** UI (per-node matrix, Dry-Run/Sync Tools, and Pull Tool from Node).
- [x] **P24.5 Security & Regression Tests (`tests/unit/p24-adaptive-placement-and-tool-sync.test.ts`, `tests/integration/p24-workflow-fleet-sync-api.test.ts`, `scripts/run-tests.mjs`):** cover heterogeneous `fleet_portable + per_stage` role-readiness placement (`tokyo-vps` + `kdk-hub` scenario), `backend.summary.active_health`, `custom_tool_get` read-tier & SHA-256 parity, `sync-tools` incremental skip / secret refusal / ACL enforcement, and `pull-tool` dry-run / workflow version bump / publish; promote both suites into `SECURITY_TEST_FILES`.

**Acceptance:** A multi-stage workflow with `fleet_portable + per_stage` automatically routes inference stages to any node whose bound role is `ready` (even when an unbound local backend is offline) and heavy tool stages to nodes satisfying binary/font/tool dependencies; operators can inspect the full-fleet readiness matrix, incrementally sync custom tools from Hub to remote nodes by SHA-256, and pull/promote tools developed on a remote node back into a new workflow version on Hub — with full secret hygiene, dry-run preview, and platform-operator authorization gates.

---

## 11g. P25 — Worker Credential Governance & Layered Readiness Probing (Builtin `pi` & External CLI Workers)

**Status:** Complete — 2026-12-22 (`P25.1`–`P25.6` implemented, audited, security-gated across 93 `--security` suites, and verified on `kdk-hub`).

**Goal:** Establish clear, enforceable credential ownership boundaries and honest multi-layer readiness probing across both built-in `pi_worker` and external CLI workers (`kimi_code`, `claude_code`, `codex`, `gemini_cli`, `hermes`, custom CLIs) — eliminating silent `pi` fallback ambiguity and false-positive `available: true` reports for unauthenticated or expired external CLIs, while surfacing actionable remediation steps in Fleet Readiness and Web Dashboard.

### Architecture & Security Invariants

1. **Distinct credential trust boundaries for built-in vs. external workers:**
   - **Built-in `pi_worker` (`builtin:pi_worker`):** API keys are **strictly owned and managed by the node** (`backend-store.ts`), never configured inside `pi`'s persistent user directory. Every run receives an ephemeral `ctx.runDir/pi-agent/models.json` routed through the per-run authenticated `127.0.0.1` `loopbackProxy` so real keys never touch disk, `no_net` OS sandboxes remain intact, and mid-run key/model failover stays transparent.
   - **External CLI workers (`cli_worker`):** Adopt a **three-tier hybrid credential model**:
     - *Tier A (BYOC local login, default for personal workstations):* reuse the CLI's native host login/OAuth session (`kimi login`, `claude login`, `codex login`) while KestrelDock enforces workspace confinement and artifact capture.
     - *Tier B (node-managed env injection, headless VPS / team nodes):* declare `${ENV_VAR}` references in `worker.env`; `cli-worker.ts` injects only the declared keys via `sanitizeWorkerEnv()` under least-privilege.
     - *Tier C (optional loopback proxy routing, opt-in):* for external CLIs that honor `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL`, allow `use_node_backend_proxy: true` to route traffic through the node's `loopbackProxy` for unified key pooling, rate limiting, and audit.
2. **Honest two-layer readiness for built-in `pi_worker`:**
   - Separate **backend readiness** (`worker.role.<role>.readiness`) from **executor readiness** (`worker.adapter.pi_worker.state`: `'ready' | 'degraded_fallback' | 'unavailable'`).
   - When the `pi` binary is absent on `PATH` (or a role binds external MCP tools), report `degraded_fallback` (falling back to built-in `generic_agent`) instead of implying native sandboxed `pi` execution; fail closed when a task or workflow explicitly requires `worker.adapter.pi_worker.state == "ready"`.
3. **Three-level readiness probing & passive circuit breaking for external CLI workers (never burn tokens on background polling):**
   - **L1 Static Probe (startup/refresh, zero cost):** executable exists on `PATH`, `--version` succeeds within bounded timeout, all `${ENV_VAR}` references in `worker.env` resolve, and `network_policy` matches role/task `local_only` ceiling.
   - **L2 Standard ACP Handshake & Heuristic Pre-check (lightweight, zero-token, cached 5–15 min):**
     - *Preferred (ACP-capable CLIs such as Kimi Code, Claude Code ACP, Gemini CLI, Codex ACP):* declare `auth_check.acp_args` (e.g. `["acp"]`); spawn stdio server and send standard JSON-RPC `initialize` → `session/new`. Extract `agentInfo`, `defaultModel`, `availableModels`, and `authMethods` terminal-login hints directly from protocol responses without guessing dotfiles or burning tokens; classify `-32000 Authentication required` as `auth_missing`.
     - *Fallback (non-ACP CLIs/scripts):* evaluate declarative `auth_check` rules (`env_any`, `files_any`, optional read-only `status_command`). Report fine-grained states: `'ready' | 'auth_missing' | 'binary_missing' | 'env_missing' | 'auth_failed' | 'quota_exceeded' | 'disabled'`.
   - **L3 On-demand Live Smoke Test & Runtime Passive Circuit Breaker:** provide explicit `kdk worker test <id> --live` for short single-turn verification; never run scheduled live inference probes. During real task execution, detect `401/403`/expired-token/quota-exhausted error signatures in `cli-worker.ts` and transition the worker into a cooldown circuit-open state (`auth_failed` / `quota_exceeded`) so the scheduler stops routing tasks to broken nodes.
4. **Actionable self-check integration:**
   - Propagate `builtin_adapters` and fine-grained `external_workers[].state` + `auth_hint` through `NodeWorkerHealthProfile`, federation sanitizer (`node-federation.ts`), and P13.7 capability snapshots (`worker.adapter.pi_worker.state`, `worker.external.<id>.state`).
   - Surface concrete fix recipes in `dependencyDiff` and `getWorkflowFleetReadiness` (e.g., `run 'kimi login' or set KIMI_API_KEY on mac-m5`, `install pi CLI or allow generic_agent fallback on tokyo-vps`).

### Work Items

- [x] **P25.1 Builtin `pi_worker` Readiness Telemetry & P13.7 Keys (`dispatcher/core/types.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-sources.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`):** expose `builtin_adapters.pi_worker` (`state: 'ready' | 'degraded_fallback' | 'unavailable'`, `resolved_path`, `fallback_enabled`) in `NodeWorkerHealthProfile`; preserve fields in federation sanitizer; register and emit `worker.adapter.pi_worker.state` and `worker.adapter.pi_worker.available` in P13.7 capability snapshots.
- [x] **P25.2 External CLI `auth_check` Schema, Standard ACP JSON-RPC Probe & L1/L2 Cached Pre-check (`dispatcher/core/types.ts`, `dispatcher/core/worker-registry.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/node-capability-sources.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`):** extend `ExternalWorkerConfig` with optional `auth_check` (`acp_args`, `acp_timeout_ms`, `env_any`, `files_any`, `status_command`, `cache_ttl_ms`, `auth_hint`) and populate defaults for built-in presets (`claude_code`, `codex`, `kimi_code` using `~/.kimi-code/config.toml` + `acp_args: ["acp"]`, `gemini_cli`, `hermes`); implement `probeAcpHandshake()` (zero-token `initialize` + `session/new`) and TTL-cached L2 evaluation; emit `external_workers[].state` and P13.7 `worker.external.<id>.state` (keeping `available` true only when `state === 'ready'`).
- [x] **P25.3 Runtime Passive Circuit Breaker & Optional Proxy Routing for `cli_worker` (`dispatcher/core/types.ts`, `dispatcher/adapters/cli-worker.ts`, `dispatcher/core/worker-registry.ts`):** classify auth/quota failure signatures (`401/403`, expired token, `429/insufficient_quota`) from external CLI stderr/stdout into bounded cooldown states (`auth_failed` / `quota_exceeded`, auto-reset on cooldown expiry, successful run, or `testWorker()`); add opt-in `use_node_backend_proxy` to route compatible external CLIs through the per-run `loopbackProxy`.
- [x] **P25.4 Fleet Readiness Diagnostics, CLI `--live` Probe & Web Dashboard (`dispatcher/pro/workflow-definition.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/cli/index.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui/views/`):** surface `auth_missing` / `auth_failed` / `quota_exceeded` / `degraded_fallback` in `dependencyDiff` and `getWorkflowFleetReadiness` `suggestedActions`; add `kdk worker test <id> --live` and `kdk worker list` state columns; render layered L1/L2/L3 status badges, cooldown timers, and one-line fix hints in Web Dashboard.
- [x] **P25.5 Unit, Federation & Security Tests (`tests/unit/p25-worker-readiness-and-auth.test.ts`, `tests/integration/p25-cli-worker-circuit-breaker.test.ts`, `scripts/run-tests.mjs`):** verify `pi_worker` native vs. `degraded_fallback` reporting, L2 `auth_check` env/file/command/ACP caching without token burn, secret redaction in `auth_hint`/logs, passive circuit breaker trip & cooldown recovery, federation sanitizer parity, and Fleet Readiness remediation hints; promoted both suites into `SECURITY_TEST_FILES` (93 files).
- [x] **P25.6 Unified ACP Execution Mode for External Workers (`dispatcher/adapters/cli-worker.ts`, `dispatcher/core/types.ts`, `dispatcher/core/worker-registry.ts`, `dispatcher/cli/index.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`):** added optional `protocol: 'cli' | 'acp'` execution mode on `ExternalWorkerConfig` so ACP-capable workers run over persistent stdio JSON-RPC (`initialize` → `session/new` → optional `session/set_mode` → `session/prompt` → `session/update` streaming → `session/cancel` on abort), mapping read-only roles to ACP `plan` mode and write roles to `auto` mode, with `liveSmokeTestWorker()` ACP support and Dashboard UI controls.

**Acceptance:** Operators and the workflow scheduler can distinguish native sandboxed `pi` execution from `generic_agent` fallback on every node; unauthenticated or expired external CLI workers report `auth_missing` / `auth_failed` / `quota_exceeded` (never false-positive `ready`) without burning tokens on background polling; `kdk worker test <id> --live` validates end-to-end execution on demand; and `get_workflow_fleet_readiness` outputs concrete, per-node credential/binary remediation actions.

---

## 11h. P26 — Unified Fleet Release & Safe Node Auto-Upgrade

**Status:** Phase 1 Complete (`P26.1`–`P26.6`, verified 2026-12-23 + verification/rollback hardening pushed at `5799de8`); Phase 1.5 (`P26.8` bootstrap & cross-platform managed-layout convergence) Implemented on Linux/core (`P26.8.1`, `P26.8.2`, `P26.8.4` complete; `P26.8.3` & `P26.8.5` implemented & statically verified on `kdk-hub`, awaiting native Windows PowerShell 5.1/7 parse/smoke verification on a Windows host); Phase 2 (`P26.7` opt-in auto-rollout scheduler) Deferred / On-demand (schema + `FleetAutoRolloutScheduler` foundations landed at `5799de8`).

**Goal:** converge fragmented upgrade paths onto one canonical, brick-resistant fleet upgrade architecture (`DeploymentCore` + `KDK Agent` control channel + versioned release directories + atomic `active-release.json` pointer + local Watchdog self-healing rollback). Eliminate the legacy `shell_exec` + `npm install -g` remote upgrade path and direct `push-release.mjs` bypass so online fleet upgrades share one layout, one security boundary, and one recovery contract across Linux, macOS, and Windows.

### Baseline findings (2026-12-22, repository audit)

1. **Default deployment eligibility is present, but is not an automatic-update scheduler.** Normal non-readonly/non-dev registration assigns `deployment_transport.provider: 'kdk_agent'` unless `--no-auto-deploy` is supplied, and writes a deploy-enabled profile. `buildOnlineUpgradePlan()` can select eligible Agent nodes such as `allen-laptop` (`deploy_method: federation_agent`). This means eligibility/plan inclusion does not mean unattended installation is scheduled.
2. **The KDK Agent Provider is implemented but not assembled by the Hub runtime.** `KdkAgentDeploymentTransportProvider` and `FederationKdkAgentDeploymentChannel` exist, but `Dispatcher` currently initializes `deploymentProviders` with only the opt-in SSH provider, or an empty array. A `kdk_agent` binding therefore resolves to `provider_unavailable`.
3. **The production control-channel mapping and remote operation receiver are incomplete.** The channel driver requires a Hub-trusted `(control_channel_id, node_id) -> { url, bearerToken }` resolver and sends typed deployment operations. `remote-server.ts` currently exposes `POST /ops/restart`, with no `/ops/deployment` receiver yet.
4. **Multiple overlapping upgrade lines exist and diverge in layout.** Currently the repository has 4+ overlapping paths: (a) `install.sh` / `install.ps1` (`npm install -g`), (b) Hub `git pull && npm run build`, (c) `ReleaseUpgradeManager` SSH push (`scripts/deploy/push-release.mjs`), (d) `ReleaseUpgradeManager` legacy `federation_agent` (`shell_exec` + `npm install -g` + `/ops/restart`), and (e) `DeploymentCore` (P13.8).
5. **Windows installation layouts & permissions conflict.** The legacy path updates global npm, `install-service.ps1` runs as a non-admin per-user Scheduled Task resolving `kdk` from `PATH`, while `WindowsScheduledTaskDeploymentAdapter` assumed `C:\ProgramData\KestrelDock` and a `current` directory symlink (which requires Administrator/Developer Mode on Windows, whereas NTFS Junctions are rejected by P23 path hardening).
6. **Hub-driven remote rollback cannot rescue a crashed node.** If a newly activated release fails to boot or crashes during startup, a Hub-initiated `rollback` RPC will time out against an unreachable service unless the local outer Watchdog performs autonomous rollback.
7. **Release artifact and end-to-end evidence are incomplete for the audited baseline.** Integration tests assert planning and mock transport execution but do not prove actual install, restart, health verification, and crash-triggered rollback on a Windows node.

### Update-line consolidation policy

- **Canonical Online Fleet Line (Primary — Linux / macOS / Windows):** `ReleaseUpgradeManager` (discovery/plan/explicit-confirm facade) → `DeploymentCore` → `KDK Agent` transport (`POST /ops/deployment`) → versioned directory (`<install_root>/releases/vX.Y.Z-<commit>/`) + atomic pointer file (`active-release.json`) + local Watchdog self-healing rollback. No SSH, no admin elevation, and no in-place `npm install -g` required.
- **Bootstrap & Out-of-Band Recovery Line (Secondary, shared layout):** `scripts/install.sh`, `scripts/install.ps1`, and opt-in SSH transport (`KESTRELDOCK_ENABLE_SSH_DEPLOY=1`) remain only for initial machine bootstrap or dead-node break-glass recovery, and must converge on the exact same versioned directory + `active-release.json` + Watchdog layout.
- **Development Hub Exception:** Source-checkout Hub (`git pull --ff-only && npm run build`) remains explicitly scoped to developer/source-managed Hubs only, separate from fleet node releases.
- **Deprecated / Removed Lines:** Remove the legacy `ReleaseUpgradeManager` remote `shell_exec` + `npm install -g` upgrade command and the direct `push-release.mjs` bypass once migration coverage is in place.

### Architecture and safety invariants

- **Atomic pointer file over symlinks:** Replace Windows `current` directory symlinks with an atomic JSON pointer (`<install_root>/active-release.json` written via `.tmp` + rename) recording `{ active, pending, pending_attempts, previous, last_switch_status }`. Works without Administrator privileges and avoids NTFS Junction security conflicts.
- **Local Watchdog self-healing rollback:** The outer supervisor (`run-kdk-serve.ps1` / systemd / launchd wrapper) reads `active-release.json` on each start. When `pending` is set, it launches the pending release; the new `kdk serve` promotes `pending -> active` only after passing local bind/startup self-check. If the pending process crashes early or fails to promote within the attempt budget (e.g., 2 rapid failures / 30s), the Watchdog autonomously drops `pending` and relaunches `active` without needing a Hub RPC.
- **User-writable Windows default root:** Default per-user Windows Scheduled Task nodes to `%LOCALAPPDATA%\KestrelDock` (resolved to an absolute drive-letter path, e.g. `C:\Users\<user>\AppData\Local\KestrelDock`). Reserve `C:\ProgramData\KestrelDock` strictly for explicitly elevated/SYSTEM installs.
- **Simplified remote deployment contract:** Keep `/ops/deployment` minimal and idempotent:
  - `stage`: verify node/channel binding, idempotency key, artifact allowlist & SHA-256 (supporting GitHub Release + `SHA256SUMS.txt` directly or via Hub proxy/cache), extract into `releases/vX.Y.Z-<commit>/` without touching the running process.
  - `switch`: verify staged release integrity and non-downgrade policy (unless explicit recovery rollback is requested), atomically write `pending` in `active-release.json`, and trigger graceful self-restart (exit code `42`).
  - Verification reuses existing authenticated node probe telemetry, extended with `active_release`, `install_root`, and `last_switch_status`.
- **Hub authority & operator safety:** Resolve endpoints and credentials exclusively from Hub-owned federation/node records; redact secrets; preserve explicit `confirm: true` for production upgrades; never upgrade `kdk-hub` itself or touch live nodes in automated tests.

### Work items

#### Phase 1 — Core Closure & Brick-Resistant Windows Upgrade (Active)

- [x] **P26.1 Hub `kdk_agent` Provider assembly & Windows root normalization:** inject `KdkAgentDeploymentTransportProvider` into `Dispatcher` using Hub-owned `NodeFederationManager.resolveKdkAgentDeploymentEndpoint`; fix Windows per-user default `install_root` to user-writable `%LOCALAPPDATA%\KestrelDock` (migrating legacy `global-npm` safely without weakening path/junction checks); add startup/preflight diagnostics distinguishing missing provider, missing endpoint, and missing credentials without leaking secrets. *(Completed 2026-12-22: verified via `npm run typecheck`, `npm run build`, and 5 deployment unit suites.)*
- [x] **P26.2 Atomic pointer & Watchdog self-healing runtime:** implement `active-release.json` read/write/promotion logic and update `WindowsScheduledTaskDeploymentAdapter` + `scripts/windows/install-service.ps1` (plus Linux/macOS launcher parity) so the Watchdog boots `pending`/`active` releases and autonomously rolls back on startup crash without Hub intervention; add `-Action migrate-managed` to migrate existing `global-npm` Windows Scheduled Tasks cleanly. *(Completed 2026-12-22: `dispatcher/core/release-pointer.ts`, `kdk serve` startup promotion, Watchdog auto-rollback in `WindowsScheduledTaskDeploymentAdapter`, `install-service.ps1 -Action migrate-managed`, PowerShell 5.1 BOM-free JSON writes + BOM-tolerant reads, `tests/unit/release-pointer.test.ts` verified, and syntax + `-DryRun` verified on `allen-laptop` Windows PowerShell `5.1.26100.10248`.)*
- [x] **P26.3 Remote KDK Agent `/ops/deployment` handler:** implement authenticated, target-bound, idempotent `POST /ops/deployment` in `remote-server.ts` supporting `stage` and `switch` (plus compatibility mapping for `DeploymentCore` transport operations), enforcing node/channel binding, SHA-256 verification against `SHA256SUMS.txt` / release manifest, path/junction rejection, bounded timeouts, and audit logging; expose `active_release` & `last_switch_status` in node probe info. *(Completed 2026-12-22: `dispatcher/core/agent-deployment-handler.ts`, `POST /ops/deployment`, `deployment_runtime` in `/health` & `/federation/info`, and `tests/unit/remote-deployment-ops.test.ts` verified.)*
- [x] **P26.4 Release artifact contract & optional Hub proxy:** standardize on GitHub Release tarball + `SHA256SUMS.txt` (with optional Hub-side verified cache/proxy for nodes with slow GitHub access); block same-version reinstalls and implicit downgrades unless an explicit recovery flag is set. *(Completed 2026-12-22: `verifyAndCacheReleaseTarball`, `SHA256SUMS.txt` pinning, and same-version/downgrade guard verified in `tests/unit/release-upgrade-deployment-core.test.ts` & `tests/unit/remote-deployment-ops.test.ts`.)*
- [x] **P26.5 Unify `ReleaseUpgradeManager` with `DeploymentCore`:** keep release discovery, upgrade plan preview, and explicit `confirm: true` CLI/Web API entry points in `ReleaseUpgradeManager`, but route all node upgrade execution through `DeploymentCore`; remove the legacy remote `shell_exec` `npm install -g` path and direct `push-release.mjs` bypass once migration tests pass. *(Completed 2026-12-22: `Dispatcher.upgradeRemoteNodeViaDeploymentCore` replaces legacy `shell_exec` path; verified end-to-end via `tests/unit/release-upgrade-deployment-core.test.ts` and `tests/integration/release-updater.test.ts`.)*
- [x] **P26.6 Real-node acceptance & security regression:** add deterministic contract/security tests (tampered checksums, wrong-node/channel requests, replay, path traversal/junction, crash-induced Watchdog auto-rollback, `global-npm` profile migration) and an opt-in live E2E suite. After explicit operator authorization and with a newer verified release, validate install → restart → health verify → injected-crash auto-rollback on `allen-laptop` as the first Windows canary. *(Completed 2026-12-23: 97 allowlisted `--security` suites + full `npm test` passed; released `v0.9.2` (`b4f9e89`), migrated `allen-laptop` to `%LOCALAPPDATA%\KestrelDock` managed Watchdog layout, verified live Hub `DeploymentCore` -> `POST /ops/deployment` upgrade (`upg_mxzhc46k_664aaab3`, `active_release=v0.9.2`, `last_switch_status=promoted`, `git_commit=b4f9e892e8d2427ba0ad69740db63099f44aa5f9`), and verified live injected-crash Watchdog autonomous rollback (`v0.9.3-crashtest` -> `v0.9.2`, `last_switch_status=rolled_back`, `pid 15240 -> 11352` in 12.3s).)*

#### Phase 1.5 — Bootstrap & Cross-Platform Managed Layout Convergence (Implemented — awaiting native Windows `.ps1` parse/smoke verification)

> **Audit reconciliation (2026-12-24):** While `P26.2` delivered `release-pointer.ts` and Windows `-Action migrate-managed`, the one-click bootstrap scripts (`scripts/install.sh`, `scripts/install.ps1`) and default `scripts/windows/install-service.ps1 -Action install` still install global npm packages without `KDK_INSTALL_ROOT`, `active-release.json`, or a Linux/macOS `run-kdk-serve.sh` Watchdog launcher. `P26.8` closes this gap to satisfy the **Bootstrap & Out-of-Band Recovery Line** policy above without rewriting accepted `P26.2` records.

- [x] **P26.8.1 Linux/macOS managed one-click installer (`scripts/install.sh`):** default to the managed release layout using `kestreldock-<TAG>-universal.tar.gz` + `SHA256SUMS.txt` (with optional `.manifest.json` verification), rejecting symlinks in both archive entries and the extracted tree; extract to `<install_root>/releases/<TAG>` (non-root default `$HOME/.local/share/kestreldock`, root default `/opt/kestreldock`, no `sudo` needed for non-root); atomically write `active-release.json`; generate `run-kdk-serve.sh` Watchdog (`SIGTERM`/`SIGINT` forwarding, exit code `42` restart, `pending_attempts` exhaustion / missing-entrypoint auto-rollback); install `kdk`/`kestreldock` CLI shims resolving `active-release.json` in `$HOME/.local/bin` (or `/usr/local/bin` for root); support `--install-root`, `--install-service`, `--from-dir` (offline/test), and `--legacy-global` opt-out; do not bind/expose port `8790` unless `--install-service` is explicitly passed; detect pre-existing SSH symlink `/opt/kestreldock/current` layouts and fail/warn cleanly with migration guidance instead of overwriting them silently. *(Completed 2026-12-24: verified via `bash -n` and live process tests in `tests/unit/managed-installer.test.ts` covering dry-run, install, same-version skip, upgrade retaining `previous`, tampered SHA-256, archive symlink & SSH `/current` symlink rejection, `pending` promotion, crash-budget/missing-entry auto-rollback, exit `42` switch, and `SIGTERM` forwarding.)*
- [x] **P26.8.2 Linux/macOS managed service lifecycle helper (`scripts/linux/install-service.sh`):** implement `install | migrate-managed | start | stop | status | uninstall` supporting `systemd --user` (default, no `sudo`), `--system` (`/etc/systemd/system/`), and macOS `LaunchAgents`, launching `<install_root>/run-kdk-serve.sh` with `KDK_INSTALL_ROOT` injected and refusing silent overwrites of existing SSH symlink-managed `kdk.service` units. (Automatically bundled via `package.json` `files` entry `scripts/linux`.) *(Completed 2026-12-24: verified via `bash -n` and `tests/unit/managed-installer.test.ts` covering `--dry-run`, flag/port validation, and SSH `/current` unit overwrite guard.)*
- [ ] **P26.8.3 Windows managed one-click installer & service parity (`scripts/install.ps1`, `scripts/windows/install-service.ps1`):** default `scripts/install.ps1` (PowerShell 5.1 & 7+) to `%LOCALAPPDATA%\KestrelDock`, verify `SHA256SUMS.txt` and reject symlinks/NTFS reparse points, extract `universal.tar.gz` to `releases\<TAG>`, write UTF-8 BOM-free `active-release.json`, create `bin\kdk.{cmd,ps1}` + `bin\kestreldock.{cmd,ps1}` shims and idempotently add `bin` to user `PATH` (supporting `-InstallRoot`, `-InstallService`, `-FromDir`, and `-LegacyGlobal`). Extract shared `New-ManagedWatchdogLauncher` in `scripts/windows/install-service.ps1` so `-Action install` defaults to the managed Watchdog layout (reusing existing `active-release.json`, auto-migrating global-npm-only hosts to `v<ver>-migrated`, preserving `-LegacyGlobal`), handle `.stop-serve` across `stop`/`status`/`uninstall`, and print `deployment_runtime` in `status`. *(Implemented & statically verified on `kdk-hub` 2026-12-24; final checkbox awaits native Windows PowerShell 5.1/7 syntax & `-DryRun` verification on a Windows host such as `allen-laptop`.)*
- [x] **P26.8.4 `KDK_RELEASE_DIR` resolution & `kdk node add` guidance (`dispatcher/core/remote-server.ts`, `dispatcher/cli/index.ts`):** unify `getBuildGitCommit()` so when both `KDK_INSTALL_ROOT` and a safe release dir name `KDK_RELEASE_DIR` are set, `releases/<KDK_RELEASE_DIR>/build-info.json` is resolved first (preserving direct-path, module package root, and `cwd` fallbacks for backward compatibility). When `kdk node add` probes an online `kdk_agent` node reporting `deployment_runtime.managed === false`, print actionable unmanaged remediation commands (`migrate-managed` / `install-service`) for that platform. *(Completed 2026-12-24: `resolveBuildGitCommit()` in `remote-server.ts` and `formatUnmanagedAgentNodeGuidance()` in `release-pointer.ts` wired into `cli/index.ts` and verified in `tests/unit/managed-installer.test.ts`.)*
- [ ] **P26.8.5 Deterministic tests, docs & platform validation (`tests/unit/managed-installer.test.ts`, `scripts/run-tests.mjs`, docs):** add `tests/unit/managed-installer.test.ts` and register it in `SECURITY_TEST_FILES` (107 → 108 files) covering `install.sh` dry-run/install/same-version-skip/upgrade-retaining-previous, tampered SHA-256 and symlink rejection, `run-kdk-serve.sh` `pending` startup promotion, crash-budget auto-rollback, and exit code `42` switch, `install-service.sh` dry-run & flag validation, and `.ps1` static contract checks; sync `README.md`, `README.zh-CN.md`, `docs/GETTING_STARTED*.md`, and `docs/MULTI_NODE_FEDERATION*.md`. Record native Windows PowerShell 5.1/7 syntax & runtime validation separately on a Windows host (e.g., `allen-laptop`) because `kdk-hub` does not have `pwsh`/`powershell` (per Rules 4 & 11). *(Deterministic suite, 108-file security gate, full `npm test`, and 6 EN/ZH docs completed & verified on `kdk-hub` 2026-12-24; awaiting native Windows `.ps1` parse/smoke evidence on a Windows host to close.)*

#### Phase 2 — Opt-In Fleet Auto-Rollout Scheduler (Deferred / On-Demand)

- [ ] **P26.7 Opt-in automatic rollout scheduler:** after Phase 1 / Phase 1.5 are proven across multiple releases on Linux/macOS/Windows, wire background release polling, approval gates, and persistent audit history onto the opt-in scheduler foundations landed at `5799de8` (`DeploymentProfileV1.upgrade_policy` defaulting to `plan_only`, plus disabled-by-default `FleetAutoRolloutScheduler` with UTC maintenance windows, reconnect backoff, drain checks, canary-first ordering, and auto-pause on failure). Default policy remains `plan_only` / explicit human approval.

### Acceptance (Phase 1)

- A normal eligible `kdk_agent` node passes Hub preflight without `provider_unavailable`, and missing endpoint/credential states are distinguishable and fail closed.
- `POST /ops/deployment` (`stage` + `switch`) completes end-to-end through an authenticated, target-bound Agent channel without requiring Windows Administrator privileges or directory symlinks; tampered checksums, wrong-node requests, replayed operations, path traversal, and NTFS junctions are rejected.
- Windows Scheduled Task runs from `<install_root>/releases/<active>` via `active-release.json`; injecting a startup crash into a staged release triggers local Watchdog rollback to the previous version and restores healthy node probe status without manual intervention.
- Only one canonical online upgrade path executes in production (`ReleaseUpgradeManager` → `DeploymentCore` → `kdk_agent`); legacy `npm install -g` remote execution is removed.
- `npm run typecheck`, `npm run build`, focused P26 suites, `npm run deploy:test`, security regression tests, and `git diff --check` pass. Live `allen-laptop` canary evidence is recorded separately from CI evidence.

### Acceptance (Phase 1.5 — P26.8)

- Fresh non-root `scripts/install.sh` (and Windows `scripts/install.ps1`) installs into the managed release root with `active-release.json`, Watchdog launcher, and CLI shim without `sudo`/Administrator elevation or in-place `npm install -g`, and does not start listening on `8790` unless `--install-service` / `-InstallService` is requested.
- Pre-existing SSH symlink `/opt/kestreldock/current` layouts are detected without silent overwrite, and explicit `--legacy-global` / `-LegacyGlobal` fallback remains functional.
- `run-kdk-serve.sh` promotes `pending`, switches on exit code `42`, forwards `SIGTERM`/`SIGINT`, and autonomously rolls back on missing entrypoint or exhausted `pending_attempts`.
- `getBuildGitCommit()` resolves `releases/<KDK_RELEASE_DIR>/build-info.json` when both env vars are set, and `kdk node add` warns with remediation commands for online unmanaged `kdk_agent` nodes.
- `bash -n`, `npm run typecheck`, `npm run build`, `npm run deploy:test`, `npm run test:security` (108 files), `npm test`, and `git diff --check` pass; Windows `.ps1` native parse/smoke verification is recorded on a Windows host before marking `P26.8.3` / `P26.8.5` fully closed.

---

## 11i. P27 — Worker-Aware Task Allocation, Capability-First Placement & Explicit Tool-Runner Degradation

**Status:** Complete — 2026-12-23. P27.1–P27.7 are complete, including versioned Role fallback plans, task fulfillment persistence, Workflow degradation gates, compact routing/degradation operator surfaces, deterministic security gates across 104 security-listed files, and operator-authorized `mac-m5` plus isolated loopback model-less/tool-only peer acceptance. The operator explicitly accepted isolated loopback peer evidence for this closeout; no independent physical peer was configured or contacted.

**Goal:** make backend health a dependency of only the Workers that actually need inference, and replace backend-first node selection with deterministic selection of eligible `(node, worker)` execution pairs. Deterministic tool tasks should run directly on healthy `tool_worker` capacity; agentic tasks should use a healthy authorized built-in, external CLI, or model-bound Worker; local model bindings should be selected when local data policy, an explicit model/backend pin, or model-specific capabilities require them. When no reasoning Worker is available, every Role may enter an explicit `tool_runner` degradation path, with partial or context-only fulfillment clearly distinguished from complete task fulfillment.

### Baseline findings (2026-12-23)

1. **Role readiness is backend-gated.** `buildNodeWorkerHealthProfile()` resolves `role.capability` and rejects an unavailable bound backend before producing `role_readiness`, even when the Role authorizes other Workers (`dispatcher/core/worker-health.ts`). P25 built-in and external Worker readiness is exported as telemetry but does not yet participate in this per-Role decision.
2. **Automatic node selection precedes concrete Worker selection.** `selectBestNodeForRole()` runs before `resolveWorkerForRole()`. Consequently, `constraints.worker`, Agent preference, Role default Worker, CLI authentication state, and backend-proxy requirements cannot jointly determine the initial candidate-node set.
3. **Node health is too backend-centric.** A configured-but-unavailable backend can make the aggregate Worker-health state `unavailable` while deterministic tool capacity or an independent external CLI remains usable. Node-level health must summarize multiple execution planes instead of acting as a global model-availability switch.
4. **`tool_runner` is already model-independent but semantically narrower than an Agent.** It directly executes declared filesystem, repository, shell, Office, and custom-tool operations with `capability: null`. It cannot generally replace planning, code generation, review judgement, diagnosis, or visual understanding.
5. **Current zero-model fallback needs explicit fulfillment semantics.** It can produce schema-valid artifacts or context while the overall task is only partially satisfied. A successful process exit and valid result schema must not be presented as proof that a Writer implementation, Tester diagnosis, Reviewer audit, or UI inspection is complete.

### Approaches considered

- **Retain backend-first eligibility and add more execution-time fallback.** Rejected because healthy CLI Workers can still be excluded before their adapter is invoked, and fallback remains reactive instead of capability-driven.
- **Use one global `tool_runner → CLI/built-in → model backend` priority for every task.** Rejected because deterministic tools and reasoning Workers have different result semantics, and local/model-pinned tasks must be able to promote a specific model binding ahead of otherwise healthy generic Workers.
- **Adopt requirement-driven `(node, worker)` candidate planning with explicit universal degradation.** Selected. It reuses P13.7 hard/soft capability matching, P20 Role allowlists and tighten-only network policy, P22 model health/capabilities, and P25 layered Worker readiness while keeping execution quality and degradation visible.

### Target allocation contract

1. **Resolve task requirements before placement.** Determine execution mode (`deterministic`, `agent`, or an explicitly degraded agent task), Role/Agent version, required built-in/MCP tools, workspace and data locality, write access, network ceiling, explicit node/Worker/backend/model pins, context/tool/vision requirements, storage/resources, and acceptance requirements.
2. **Enumerate `(node, worker)` candidates.** Apply explicit pins, Role/Group `allowed_workers`, `data_policy`, `network_scope`, trust zone, read-only/write-access rules, workspace locality, resource/storage requirements, evidence freshness, and hard model/tool requirements before scoring. Unknown hard evidence continues to fail closed.
3. **Evaluate dependencies per Worker:**
   - `tool_worker`: required deterministic tool, permission tier, workspace/sandbox compatibility, and tool/queue capacity; no inference backend is required.
   - External `cli_worker`: enabled registration, executable, L1/L2/ACP readiness, closed credential/quota circuit, authorized network policy, and protocol compatibility. Require a node backend only when the Worker declares `use_node_backend_proxy` or another explicit backend dependency.
   - `pi_worker` / `generic_agent`: adapter availability plus the resolved capability binding, healthy routed backend/model, required model features, context/output limits, and local/cloud data-policy compliance.
   - `tool_runner` degradation: a registered deterministic fallback plan compatible with the original Role's permission, workspace, sandbox, data-policy, and artifact contracts.
4. **Rank only eligible primary candidates.** Explicit caller/Agent/Role preferences come first, followed by fulfillment capability, required model/locality fit, verified execution quality, health/freshness, available capacity, queue pressure, data/cache locality, node priority, and cost/latency. A fixed Worker-type ranking must never override a hard pin or produce a lower-capability result silently.
5. **Apply deterministic task economy.** A fully specified deterministic operation goes directly to `tool_worker`; it does not consume a model slot merely because a model backend exists. Agentic tasks prefer a healthy authorized reasoning Worker. Local model Workers are mandatory for `local_only` inference or explicit local backend/model requirements and otherwise compete by capability and routing policy.
6. **Use universal automatic degradation only after primary candidates are exhausted.** If no eligible reasoning Worker remains, enter the Role's deterministic `tool_runner` fallback plan automatically. Degradation must remain inside the original authorization boundary and must emit its reason, attempted candidates, selected fallback, and fulfillment level.
7. **Separate execution success from task fulfillment.** Persist and expose `fulfillment: complete | partial | context_only`, `execution_mode`, selected `(node, worker)`, and degradation reason. `partial` and `context_only` runs may have `status=succeeded` when their fallback contract executed successfully, but CLI, MCP, REST, Dashboard, workflows, and callers must surface that the original objective remains incomplete.

### Degradation semantics by result type

- **Scout / Researcher:** collect repository snapshots, searches, RAG context, and source artifacts for the Cloud Supervisor or a later reasoning Worker; normally report `context_only` or `partial`.
- **Reviewer / Tester / UI Inspector:** run only explicitly available deterministic checks and report their evidence. Missing judgement, diagnosis, or visual analysis remains open; report `partial` unless the declared deterministic fallback contract fully satisfies the task.
- **Office / deterministic transformation Roles:** direct OOXML or other fixed transformations may report `complete` when all requested inputs and acceptance checks are present; generated template content without the requested substantive input is `partial`.
- **Writer and other mutation Roles:** fallback may emit a patch plan, exact caller-supplied transformation result, or context artifact, but must not claim implementation or verification without the corresponding deterministic evidence. It must preserve isolated-worktree and approval requirements and must not broaden writes to `workspace_direct`.
- **Workflow stages:** propagate fulfillment into stage results and quality gates. A downstream stage or workflow must not treat `partial` / `context_only` as complete unless its published contract explicitly accepts that degraded input.

### Security and compatibility invariants

- P20 remains authoritative: Role owns the Worker allowlist and network ceiling; task and Agent selections only tighten it. No fallback may move `local_only` data to an egress Worker or cloud backend.
- Explicit node, Worker, model, backend, project/workspace, and Workflow placement pins retain their current fail-closed behavior. Automatic candidate planning must not silently relocate a strict pin.
- P25 L1/L2/ACP checks remain zero-token background probes; L3 live smoke tests remain on-demand. P27 must not add per-dispatch credential probes or unbounded fanout.
- Runtime fallback continues to honor idempotency, retry, cancellation, timeout, isolated-worktree, and non-destructive execution guards. Candidate-level fallback before execution must not replay a mutation that may already have run.
- Legacy `adapter`, `worker_id`, `role_readiness`, backend summary, and node-health fields remain consumable during migration. New per-Worker evidence is additive, and compatibility projections must state when only degraded fallback is available.

### Work items

- [x] **P27.1 Per-Worker readiness and aggregate health (`worker-health.ts`, `types.ts`, federation sanitizer):** introduce bounded per-Role/per-Worker readiness records with dependency and reason codes; evaluate tool, external CLI, built-in, and model-bound dependencies independently; derive Role readiness from all authorized primary Workers and report fallback-only availability separately. Keep a node with healthy tool/CLI capacity eligible even when unrelated backends are down, while preserving legacy backend monitoring fields.
- [x] **P27.2 Requirement resolver and `(node, worker)` candidate planner (`worker-registry.ts`, `node-capability-matching.ts`, `node-capability-sources.ts`):** resolve task/Agent/Role Worker preference and model/tool/locality requirements before node scoring; compile hard constraints and soft preferences into the P13.7 evidence model; return a deterministic, bounded candidate list with rejection reasons and freshness evidence.
- [x] **P27.3 Dispatcher and Workflow placement integration (`dispatcher.ts`, `node-federation.ts`, `workflow-definition.ts`, Workflow coordinator):** replace backend-first automatic dispatch with selected execution pairs; retain existing headroom/pressure/queue/storage/resource scoring as ranking inputs; pin the selected pair and requirement snapshot into task/Workflow run records; make direct `tool_runner`, local opportunistic offload, explicit `auto`, and per-stage placement share the same eligibility semantics.
- [x] **P27.4 Model-capability gating and local-model selection:** use P11/P22 model ID, backend, context/output, `supports_tools`, health, locality, and future declared vision capabilities to filter model-bound candidates. Add positive selection for local data and explicit model tasks instead of treating local models as a generic last resort; keep all fallback chains inside P20/P22 policy.
**Completion evidence (2026-12-23):** P27.1–P27.4 now include additive per-Worker health/federation sanitization; deterministic candidate fallback with explicit-pin/`local_only` guards; P13.7 requirement snapshots and bounded candidate/freshness evidence; local/remote execution-pair pinning; Workflow ready-Worker facts, persisted pair/requirement snapshots, actual stage pinning, and reassignment cleanup; model ID, context/output, `supports_tools`, and explicit vision gates; and policy-safe positive local-model ranking. Focused P11/P15/P20/P24/P25/P27/federation suites, test runner, typecheck, build, and full `npm test` passed. P27.5 adds versioned fallback-plan IDs, `complete`/`partial`/`context_only` task fulfillment persisted through existing audit JSON, Writer context-only fallback without false patches, Office structured-vs-template fulfillment, and Workflow default degradation rejection with explicit acceptance/propagation. P27.6 adds compact MCP/CLI fulfillment diagnostics, consistent secret-redacted degradation reasons, bilingual Dashboard badges and bounded route-candidate summaries, Workflow stage Worker/fulfillment display, and Fleet Readiness selected-pair/requirement snapshots. P27.7 deterministic work promotes seven focused health/routing/degradation files into a canonical 104-file security gate, delegates the legacy security entry to that gate, covers mixed model/CLI pins, local and remote stale Worker evidence, no-egress side-effect prevention, and single-execution non-idempotent fallback guards, and fixes stale Worker samples being selected despite fresh heartbeat telemetry. Operator-authorized acceptance then passed on `mac-m5` and isolated real loopback Lite/Pro gateways, closing P27 under the explicitly accepted isolated-peer scope.

- [x] **P27.5 Universal `tool_runner` degradation and fulfillment contract:** define versioned, bounded Role fallback plans over existing deterministic tools; add `fulfillment`, degradation reason, and fallback-plan identity to task results/events/artifacts; migrate the existing zero-model OOXML/context handoff into this contract without losing current Office functionality. Writer, Tester, Reviewer, and UI fallback results must expose missing reasoning/verification explicitly.
- [x] **P27.6 Routing explainability and operator UI:** expose selected pair, ordered candidate/rejection summary, fallback reason, and fulfillment through task events, CLI `kdk logs/status`, relevant MCP responses, Fleet Readiness, and Dashboard task/Workflow views. Do not expose credentials, backend URLs, prompts, or sensitive tool arguments in candidate diagnostics.
- [x] **P27.7 Regression, security, and live mac-m5 acceptance:** add focused unit/integration suites for mixed tool/CLI/model fleets, backend outage with healthy CLI, backend-only and CLI-only nodes, explicit pins, stale evidence, network isolation, degradation fulfillment, Workflow gates, and mutation replay prevention; promote routing/security suites into `SECURITY_TEST_FILES`. After deterministic gates pass and with explicit operator authorization, validate the scenarios on `mac-m5` and a model-less/tool-only peer without upgrading unrelated fleet nodes.

  **Deterministic evidence (2026-12-23):** promoted `worker-health`, `resource-aware-scheduling`, all five focused P27 suites, and their new mixed-fleet/stale/no-egress/replay cases into `SECURITY_TEST_FILES`; `run-security-tests.mjs` now delegates to the same canonical gate. Added fail-closed local/remote rejection of stale Worker samples. `npm run typecheck`, `npm run build`, `npm run test:runner` (14/14), `npm run deploy:test`, `npm run test:security` (104 files, 6 expected native Windows/Linux platform skips, 0 failures), full `npm test` (the same 6 platform skips plus 1 opt-in live oMLX skip, 0 failures), and `git diff --check` passed on the final acceptance state.

  **Authorized acceptance evidence (2026-12-23):** on the existing `mac-m5` configuration, `run_my00ulzk_d0797f35` completed direct `rg_search` through `builtin:tool_worker` with `fulfillment=complete`, `local_only`, and zero model calls; `run_my00uvsy_a24185a3` returned `P27_MODEL_OK` through `builtin:generic_agent`, backend `local_primary`, model `Qwen4-35B-A3B-Uncensored-MLX-AD-8bit`, with `fulfillment=complete`. With explicit operator approval for isolated setup, real temporary Dispatcher/loopback gateway scenarios passed: model-less Lite Worker federation and direct `tool_runner` execution (1/1); backend-offline healthy CLI with omitted/`auto` targets, unavailable explicit Worker-pin rejection, no-egress marker enforcement, and one-shot non-idempotent failure (5/5); and Workflow degraded-stage default rejection plus explicit acceptance (1/1). Evidence is under uncommitted `outputs/p27-live-acceptance-20261223-185932/`. The operator accepted this isolated loopback peer scope for P27.7 closeout; no independent physical peer was registered, no existing service was restarted or reconfigured, and no unrelated fleet node was contacted.

  **Operator freshness requirement:** keep Worker-health sampling comfortably below the existing 30-second freshness boundary. Within explicit local/remote placement, stale Worker evidence rejects both reasoning and `tool_worker` candidates with `health_telemetry_stale`; deterministic backend independence does not make stale tool-capacity evidence authoritative. A stalled sampler can therefore make pairs temporarily ineligible until fresh telemetry arrives.

### Acceptance

- A node with no healthy backend remains eligible for direct `tool_runner` work and for any healthy authorized external CLI that has no backend dependency.
- A `cloud_allowed` Role can route to a healthy CLI on a backend-offline node; the same task with effective `local_only` cannot use that egress CLI and selects an eligible local Worker or local deterministic fallback.
- A `local_only` or explicit backend/model task reaches only a compliant model-bound Worker; tool/context/output requirements reject incapable models even when their backend endpoint is healthy.
- Node selection observes the actual task/Agent/Role Worker choice, and all equal candidates resolve deterministically with auditable reason codes.
- With every reasoning Worker unavailable, automatic `tool_runner` degradation produces the Role's declared fallback evidence and an accurate `complete`, `partial`, or `context_only` fulfillment value. No Writer or verifier reports unperformed work as complete.
- All fallback and cross-node paths preserve Role allowlists, trust zones, workspace/sandbox rules, credential isolation, retries/idempotency, human approval, and Workflow quality gates.
- `npm run typecheck`, `npm run build`, focused P27 suites, `npm run test:runner`, `npm run deploy:test`, full/security test suites, and `git diff --check` pass. Live-node evidence is recorded separately from deterministic CI evidence.

---

## 11j. P28 — Role-First Progressive Disclosure, Ephemeral DAG Hook Convergence & Configurable Degradation

**Status:** Complete — 2026-12-23 (`P28.1`–`P28.5` implemented, security-gated across 106 `--security` files, and verified on `kdk-hub`).

**Goal:** reduce day-to-day cognitive overhead across the five-layer `Agent → Role → Worker → Backend → Node` model without weakening Role-locked security boundaries or P17.2 Core/Pro isolation. Deliver Role-first progressive disclosure in the Dashboard and APIs, converge lightweight P11.4 ephemeral DAGs onto the P15 engine via `workflow-platform-hook.ts` so they inherit P27 `(node, worker)` pinning and `acceptDegradedFulfillment` gates, upgrade P27 `role-fallback-plans` from name-suffix heuristics to declarative Role metadata, and connect P24/P25/P27 Fleet Readiness diagnostics to P13.6 Guarded Operations Advisory Proposals.

### Architecture & Security Invariants

1. **Backward-compatible Agent/Role APIs with Role-first progressive disclosure:**
   - `list_agents` preserves its default full catalog response so existing callers, P11 routing, and the 104-file security regression gate remain unbroken; add an opt-in `explicit_only?: boolean` filter to exclude `builtin_role` and `role_alias` entries.
   - P18 Web Dashboard separates the primary workspace (`Projects`, `Roles`, `Workflows`, `Runs`, and `(node, worker)` placement) from a collapsible **Governance** view (`Agent Registry` SemVer, Rollout, Rollback, Deprecate, Quality Cohorts), promotes P24.1 `node.roleId` as the default Workflow Studio binding, and adds an explicit `Role → Agent` promotion flow when version pinning or canary rollout is needed.
2. **Strict P17.2 Core/Pro boundary preservation for ephemeral DAG convergence:**
   - Core modules (`dispatcher/core/*`) must never import `dispatcher/pro/*` (enforced by `tests/unit/module-boundaries.test.ts`).
   - Ephemeral P11.4 DAGs (`create_agent_workflow`) delegate to P15 `ephemeral` runs exclusively through `dispatcher/core/workflow-platform-hook.ts` when Pro `workflow_engine` is active, and fall back cleanly to native Core P11.4 in Lite/Standard profiles.
   - MCP tool-surface reduction uses existing P17.4 `security.mcp_tool_groups` filtering to hide legacy P11.4 workflow tools by default rather than hard-deleting compatible endpoints.
3. **Declarative Role fallback plans strictly bounded by Role policy:**
   - Support an optional `fallback_plan` declaration on Role configs (`roles/**/role.yaml` and user overrides) that overrides the P27 name-suffix regex heuristic in `dispatcher/core/role-fallback-plans.ts` for custom Roles, while remaining strictly confined to the Role's sandbox profile, permission tier, workspace scope, and `data_policy`.
4. **Advisory-only remediation for privileged/environmental drift (P13.6 + P24 + P26):**
   - Route P24/P25/P27 Fleet Readiness `dependencyDiff` and degradation diagnostics into P13.6 Guarded Operations as structured Advisory Proposals.
   - One-click automated execution is strictly limited to SHA-256-verified, secret-scanned P24 `sync_workflow_tools` (with post-sync capability snapshot refresh). Missing Roles, credentials, binaries, or Python environments remain read-only advisories—never remotely mutating Worker Role permissions or reintroducing P26-banned remote `shell_exec` package installation.

### Work Items

- [x] **P28.1 Role-First Progressive Disclosure & Governance View Separation (`dispatcher/core/agent-registry.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui/views/agent-studio.ts`, `dispatcher/web/ui/views/workflows.ts`):** added opt-in `explicit_only` / `explicitOnly` filter to `list_agents` (MCP & REST) while preserving default catalog compatibility; added `Promote Role → Agent` quick bar and collapsible `<details>` Governance panel in Agent Studio; updated Workflow Studio stage creation and inspector to lead with canonical Roles (`node.roleId`).
- [x] **P28.2 Ephemeral DAG Convergence via `workflow-platform-hook.ts` (`dispatcher/pro/workflow-definition.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/mcp-tool-groups.ts`):** enhanced `fromLegacyAgentWorkflowSpec` for `worker_tool` and `capabilityRequirements`, added `startEphemeralWorkflowRun` and unified `runEphemeralDag` (delegating to P15 `0.0.0-ephemeral` runs via `WorkflowPlatformHook` on Pro without polluting the formal catalog, and falling back to Core P11.4 on Lite/Standard), and added `LEGACY_AGENT_WORKFLOW_MCP_TOOLS` + `excludeLegacyAgentWorkflows` filtering in `mcp-tool-groups.ts`.
- [x] **P28.3 Declarative Role Fallback Plans (`dispatcher/core/types.ts`, `dispatcher/core/registry.ts`, `dispatcher/core/role-fallback-plans.ts`, `dispatcher/core/zero-model-fallback.ts`):** added optional `fallback_plan` (`{ id, fulfillment }`) to `RoleDefinition` and `RoleEntrySchema`, wired it through `zero-model-fallback.ts`, and enforced a safety clamp preventing `isolated_worktree` Roles from claiming `complete` under zero-model degradation.
- [x] **P28.4 Fleet Readiness → P13.6 Advisory Proposal Linkage (`dispatcher/core/operation-proposals.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`):** added `buildFleetReadinessAdvisoryProposals`, attached `advisoryProposals` to `getWorkflowFleetReadiness`, and added guarded `executeFleetReadinessProposal` allowing only SHA-256-verified P24 `sync_workflow_tools` (with forced snapshot refresh) while failing closed (`advisory_only_remediation_blocked`) on missing Roles, worker credentials, and host dependencies.
- [x] **P28.5 Boundary, Compatibility & Security Regression Tests (`tests/unit/p28-role-first-and-fallback.test.ts`, `tests/integration/p28-ephemeral-dag-and-remediation.test.ts`, `tests/integration/p27-degradation.test.ts`, `scripts/run-tests.mjs`):** verified Core/Pro boundary isolation, `list_agents` compatibility, declarative fallback plan clamping, Pro ephemeral P15 vs Lite Core P11.4 execution, and advisory-only fail-closed blocking; isolated `nodesFile` in `p27-degradation.test.ts` and promoted both P28 suites into `SECURITY_TEST_FILES` (106 files).

### Acceptance

- Operators can author, run, and inspect daily Role-based tasks and Workflows in Dashboard without encountering implicit `builtin:*`/`role:*` Agent noise, while full SemVer/Rollout/Rollback governance remains one click away.
- Ephemeral DAGs submitted on Pro Hubs execute on the P15 engine through `workflow-platform-hook.ts` with P27 `(node, worker)` pinning and `acceptDegradedFulfillment` enforcement, and `tests/unit/module-boundaries.test.ts` passes with zero Core→Pro imports.
- Custom Roles with declared `fallback_plan` produce their declared `fulfillment` contract under model-less degradation without relying on Role name suffixes.
- Fleet Readiness gaps surface as P13.6 proposals; tool sync runs safely via P24 `sync_workflow_tools` with automatic post-sync readiness refresh, while Role/credential/binary gaps remain strictly advisory.

---

## 11k. P29 — Three-Tier Layered Node Readiness (`Node Ready` / `Tool Ready` / `Worker Ready`)

**Status:** Complete — 2026-12-24 (`P29.1`–`P29.4` implemented, security-gated across 109 `--security` files, and verified across full `npm test` on `kdk-hub`).

**Goal:** eliminate false-positive task routing caused by relying solely on `/v1/models` `backends_ok` or slot-only `role_readiness` checks by introducing an explicit, additive three-tier node readiness model (`readiness_layers: { node, tool, worker }`):
1. **`Node Ready`:** node reachability, heartbeat freshness, federation protocol compatibility, and non-critical resource pressure — decoupled from model backend outages so Hub control-plane operations and deterministic tools are never conflated with model availability.
2. **`Tool Ready`:** deterministic `ToolReadinessProber` that verifies real sandbox execution (bounded nonce echo through the active `SandboxProvider`), writable temp directory, readable workspace root, and passive environmental failure circuit breaking (zero tokens, TTL-cached).
3. **`Worker Ready`:** strict inference-result verification in `ModelProber` & `ResilientBackendRouter` (dynamic nonce JSON/token validation rejecting empty content, `<think>`-only truncation, and mismatched replies; passive real-traffic verification to protect free cloud API quotas; explicit `verified` vs `reachable_unverified` vs `degraded` vs `unavailable` distinction) wired into candidate ranking and operator visibility.

### Work Items

- [x] **P29.1 Layered readiness contracts & federation sanitizer (`dispatcher/core/types.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/node-federation.ts`):** add `NodeReadinessLayersV1` (`node`, `tool`, `worker`), additive `ModelHealthSnapshot` verification metadata (`verified_at`, `verification_source`, `verification_state`), and `NodeRoleWorkerReadiness.verification_state`; strictly whitelist and sanitize `readiness_layers` across federation responses while preserving full backward compatibility with legacy peers.
- [x] **P29.2 `ToolReadinessProber` sandbox & workspace self-test (`dispatcher/core/tool-readiness-prober.ts`, `dispatcher/core/dispatcher.ts`):** implement a zero-token, TTL-cached, deduplicated prober verifying writable temp dir, readable allowed workspace, real sandboxed nonce execution (`SandboxProvider.wrapCommand` + guaranteed `cleanup`), and passive environmental failure circuit breaking / recovery; wire into `Dispatcher` health sampling and `tool_worker` execution paths.
- [x] **P29.3 `Worker Ready` nonce inference verification & passive-first quota protection (`dispatcher/backends/model-prober.ts`, `dispatcher/backends/resilient-router.ts`):** upgrade `ModelProber` to validate non-empty output and exact dynamic nonce matching (rejecting empty/truncated/mismatched responses), verify tool-calling responses safely, refresh `verified` state via passive successful real traffic (`source: 'passive_traffic'`) to avoid burning cloud API quotas, and fail closed when active/passive inference verification fails even if `/v1/models` returned 200.
- [x] **P29.4 Routing preference, CLI/Dashboard 3-tier visibility & security regression gate (`dispatcher/core/worker-candidates.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/fleet-ops.ts`, `dispatcher/cli/index.ts`, `dispatcher/web/ui/views/node-ops.ts`, `tests/unit/p29-layered-readiness.test.ts`, `scripts/run-tests.mjs`):** prefer `verified` inference candidates over `reachable_unverified` in routing scores, enforce `tool` layer failure blocking for deterministic `tool_worker` tasks and optional `minWorkerVerification: 'verified'` gate, surface bilingual 3-tier badges in Dashboard `Health & Circuits` and `kdk node list`, and promote `tests/unit/p29-layered-readiness.test.ts` into `SECURITY_TEST_FILES` (`108 → 109` files).

### Acceptance

- A node with a broken sandbox or unreadable workspace reports `readiness_layers.tool.state = 'unavailable'` and is excluded from `tool_worker` placement instead of falsely reporting `ready` from slot counts.
- A model backend returning HTTP 200 on `/v1/models` but returning empty text, `<think>`-only truncation, or wrong nonce on `chatCompletion` fails `ModelProber` verification and is marked `unavailable` / `verification_state = 'failed'`.
- Successful real inference traffic passively promotes `(backend, model)` to `verified` (`source = 'passive_traffic'`) and skips redundant active probes within `skip_if_recently_used_sec`.
- Routing deterministically ranks `verified` inference nodes ahead of `reachable_unverified` nodes, while `Node Ready` remains healthy for control-plane & deterministic tool operations when backends are down.
- `npm run typecheck`, `npm run build`, `tests/unit/p29-layered-readiness.test.ts`, `npm run test:security` (109 files), `npm test`, and `git diff --check` pass.

---

## 11l. P30 — Explicit Worker Inference Modes, Local Backend Association & Verified CLI Execution

**Status:** Complete — 2026-12-24 on `feat/worker-inference-modes`; 111-file security gate, full `npm test`, and isolated real-Chrome Dashboard acceptance passed. Paid/subscription live inference was not invoked.

**Goal:** distinguish KDK-managed inference, direct local-Backend CLIs, and self-managed cloud/subscription CLIs so model dependencies, execution verification, placement, and operator configuration describe the actual execution path rather than the adapter name.

### Work items

- [x] **P30.1 Configuration & compatibility:** add optional `inference_mode` (`kdk_backend` / `local_backend` / `self_managed_cloud`) plus local `backend`/`model_id`, strict mode/network validation, CLI/REST persistence, and non-rewriting legacy projections including `unclassified_legacy`.
- [x] **P30.2 Model dependency & execution evidence:** direct local CLIs observe their associated Backend/model even with proxy disabled; self-managed cloud CLIs remain independent; L1/L2 yields `reachable_unverified`, while on-demand L3 or successful real execution records bounded `verified` evidence (default 5 minutes, maximum 15 minutes).
- [x] **P30.3 Federation & capability evidence:** whitelist effective mode, model identity and execution verification metadata; add registered P13.7 mode/execution facts without forwarding environment, credentials, endpoint URLs, or auth payloads.
- [x] **P30.4 Explicit model placement & degradation boundary:** validated `agent_requirements.backend`/`model_id` propagate into `(node, worker)` hard filtering; `allow_partial` controls whether an exhausted model requirement may use the declared `tool_runner` fallback with non-complete fulfillment, while disallowed degradation performs no fallback execution.
- [x] **P30.5 Guided Dashboard & validation:** add mode-specific Backend/model, proxy, network, and authentication controls; built-in Pi explains Role-bound local/cloud inference; REST/YAML callers may omit the new mode while Dashboard creation requires an explicit choice.

**Design and plan:** `docs/archive/superpowers/specs/2026-12-24-worker-inference-modes-design.md` and `docs/archive/superpowers/plans/2026-12-24-worker-inference-modes.md`.

---

## 11m. P31 — Hub Verified Release Cache & Private-Network Fleet Upgrades

**Status:** Implemented; deterministic, isolated loopback, and operator-approved live acceptance completed.

**Goal:** allow nodes without GitHub access to upgrade from Hub's verified Release cache through short-lived, node-bound signed URLs over an explicitly configured private network, without changing first-install/pairing policy or weakening DeploymentCore verification.

### Work items

- [x] **P31.1 Signed grants & cache endpoint:** HMAC-SHA256 grants signed by the Hub Gateway credential bind node, Release, artifact filename, SHA-256, origin, and expiry; `GET /dl/release/<grant>` streams only matching existing cache files without exposing tokens or paths.
- [x] **P31.2 Explicit Hub origin on nodes:** `KDK_RELEASE_DOWNLOAD_HOSTS` adds approved Hub hosts; HTTP is restricted to loopback/Tailscale CGNAT, redirects are rejected, and SHA-256 verification remains mandatory.
- [x] **P31.3 Just-in-time per-node distribution:** `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` enables fresh node-specific URLs immediately before each one-node rollout; existing GitHub grouping/redirect behavior remains unchanged when disabled.
- [x] **P31.4 Security and acceptance:** register focused suites, sync operator documentation, run complete deterministic gates, and verify isolated loopback plus operator-approved Nanjing/Shanghai bootstrap and upgrade without requiring GitHub access on those nodes. *(Completed 2026-12-25: full `npm test` and 71 deployment tests passed; Nanjing `upg_my27oxgs_8007a120` and Shanghai `upg_my27ptgl_34534a44` completed through Hub-signed private downloads with exact commit `a136d1d5d280710d4ad305fd04f204146ea31b6b`, healthy managed runtimes, available previous-release entrypoints, and final `already_up_to_date` dry-runs. Also fixed macOS AppleDouble archive and dangling CLI symlink bootstrap regressions.)*

**Design and plan:** `docs/archive/superpowers/specs/2026-12-24-hub-release-cache-design.md` and `docs/archive/superpowers/plans/2026-12-24-hub-release-cache.md`.

---

## 11n. P32 — Standardized, Reusable Role Skill System (`SKILL.md` v1 Frontmatter, Shared Library & Governance)

**Status:** Complete — 2026-12-26 (`P32.1`–`P32.5` implemented and verified across 117 `--security` files).

**Goal:** evolve built-in and user Role Skills from ad-hoc static markdown snippets into a standardized, reusable, path-hardened, budget-bounded capability asset layer — without breaking KestrelDock's `explicit_only` security boundary, L1 prefix cache determinism, or legacy relative-path compatibility.

### Work Items

- [x] **P32.1 Standard `SKILL.md` v1 parser, containment & prompt hygiene (`dispatcher/core/skills.ts`, `dispatcher/core/types.ts`, `dispatcher/core/registry.ts`, `dispatcher/core/prefix.ts`):**
  - Introduce `SkillFrontmatterSchema` (`id`, `name`, `description`, `version`, `required_tools`, `optional_mcp_servers`, `tags`) and `parseSkillMarkdown()` to parse, validate, and **strip** YAML frontmatter before L1 prompt injection.
  - Render semantic headings (`### Skill: <name>`) instead of raw local file paths in `buildFrozenPrefixPrompt()`, saving tokens and avoiding path leakage on 32K local models.
  - Enforce `realpath` + `containsPath` containment checks (reusing `dispatcher/platforms/sandbox-paths.ts`) on every skill lookup (`roleDir`, `fallbackRoleDir`, `builtinSharedSkillsDir`, `userSkillsDir`, `projectRoot`) so traversal/absolute/symlink escapes fail closed.
  - Enforce bounded skill size budgets (`MAX_SINGLE_SKILL_BYTES = 16 KiB`, `MAX_ROLE_SKILLS_TOTAL_BYTES = 32 KiB`), compute per-skill `sha256` & `estimated_tokens`, and validate `required_tools` against the Role's declared tool allowlist.
- [x] **P32.2 Shared Skill Library & Built-in Role Standardization (`roles/_skills/*`, `roles/**/role.yaml`):**
  - Move and standardize all 5 built-in skills into `roles/_skills/<domain>/<skill-name>/SKILL.md` with uniform v1 YAML frontmatter and concise Google-2026-aligned Markdown (skipping `_`-prefixed directories inside `scanGroupedRolesDir()`).
  - Deduplicate `office/google-workspace` so it focuses on Google MCP vs offline-export fidelity & cloud safety while composing the 3 shared Office skills.
  - Switch built-in roles to canonical logical skill IDs and reuse shared skills where tools already match (`data-analysis/analyst` → `office/spreadsheet-modeling`, `copywriting/{drafter,copy_editor}` → `office/word-docs`, `office/gworkspace_assistant` → Google Workspace + 3 Office skills).
  - Preserve backward-compatible resolution for legacy relative paths (`skills/...`, `roles/...`) in user custom roles.
- [x] **P32.3 Config, `RoleManager` Discovery/Binding & `skill_refs` Alignment (`dispatcher/core/config.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/registry.ts`):**
  - Add `userSkillsDir` (`KESTRELDOCK_USER_SKILLS_DIR` / `<userDataDir>/skills` / `~/.kestreldock/skills`).
  - Expose `RoleRegistry.listSkills()` and `RoleManager.listSkills()`, and add `skills?: string[]` to `SaveRoleInput` so API/CLI callers can explicitly bind or unbind skills while preserving existing skills when omitted.
  - Expose normalized `skillRefs` (`id@version` or legacy path) / `sha256` digests in skill metadata so future P15 `workflow-versioning.ts` `skillRefs` can bind directly to immutable skill versions.
- [x] **P32.4 Operator UI, CLI & Workflow `skillRefs` Wiring (`dispatcher/cli/index.ts`, `dispatcher/web/routes/roles-workers.ts`, `dispatcher/web/ui/views/roles.ts`, `dispatcher/web/ui/i18n.ts`, `dispatcher/web/ui.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/workflow-coordinator.ts`, `tests/integration/p32-role-skills-api.test.ts`):**
  - Added `kdk skill list|show|validate` CLI subcommands and `kdk role create --skills <id1,id2>`.
  - Added `GET /api/skills`, `GET /api/skills/:domain/:name`, `skills`/`skill_refs` fields on `GET /api/groups`, and `skills` binding support on `POST /api/roles` & `PUT /api/roles/:group/:name`, backed by atomic pre-write validation in `RoleManager.saveRole()`.
  - Added bilingual shared-skill picker & inline Markdown preview inside Dashboard Roles Manager (`views/roles.ts`), preserving legacy relative skill paths.
  - Pinned sorted `skillRefs` (`id@version`) into P15 workflow run snapshot `stageBindings` in `WorkflowPlatformCoordinator` (both formal and ephemeral runs).
- [x] **P32.5 Verification & Security Regression Gate (`tests/unit/role-skills.test.ts`, `tests/unit/bugfix-audit-regression.test.ts`, `scripts/run-tests.mjs`):**
  - Verify all built-in skills parse with valid v1 frontmatter, stay within size budgets, satisfy `required_tools`, strip frontmatter & raw paths from L1 prompts, and preserve deterministic `configHash` / `l1Hash`.
  - Verify shared skill reuse, user-layer shared skill override, legacy relative-path fallback, path traversal/symlink escape rejection, missing `required_tools` rejection, and `RoleManager.listSkills()` / `saveRole({ skills })`.

### Acceptance

- All built-in roles use canonical shared skill IDs with zero duplicated `SKILL.md` files under individual role folders.
- `buildFrozenPrefixPrompt()` contains semantic `### Skill: <name>` headings with zero YAML frontmatter or raw filesystem path leakage.
- Path traversal (`..`), outside absolute paths, symlink escapes, malformed frontmatter, oversized skills, and missing `required_tools` fail closed during `RoleRegistry.load()`.
- `npm run typecheck`, `npm run build`, `tests/unit/role-skills.test.ts`, `npm run test:security`, `npm test` (or targeted + full integration), and `git diff --check` pass.

---

## 11o. P33 — Tighten-Only MCP Scoping (`Role` Ceiling → `Agent` Subset) & Runtime MCP Call Guards

**Status:** Core complete — 2026-12-26 (`P33.1`–`P33.3` implemented and verified across 118 `--security` files; `P33.4` Dashboard Agent Studio MCP subset picker & task-level `constraints.mcp_mode` tracked as follow-up).

**Goal:** eliminate runaway MCP tool-call loops and unnecessary `pi_worker` fallbacks without breaking KestrelDock's core security invariant (Role owns execution grants, `data_policy`, and permission ceilings; Agent can only tighten).

### Work Items

- [x] **P33.1 Runtime MCP call guards & early wrap-up turn (`dispatcher/adapters/generic-agent.ts`):**
  - Add per-run deterministic MCP call deduplication cache keyed by `(serverId, toolName, canonicalArgs)` so identical retries reuse prior results instead of re-invoking external MCP servers.
  - Add per-run consecutive-failure circuit breaker (trip after 2 failures for the same `(serverId, toolName)` in one run), guiding the model to switch strategy or converge.
  - Add soft per-run MCP call ceiling (`Math.max(4, Math.min(24, effectiveRoleMaxTurns * 2))`) that stops extra external MCP calls while leaving built-in deliverable tools (e.g. `office_create_docx`, `office_create_xlsx`) and synthesis available.
  - Inject a final-tool-turn wrap-up hint when `maxTurns >= 2 && turn === maxTurns - 1` so models stop exploratory research while they can still invoke deliverable tools before the final text-only synthesis fallback.
- [x] **P33.2 Agent-level tighten-only `mcp_tools` subset (`dispatcher/core/agent-registry.ts`, `dispatcher/core/dispatcher/agent-operations-service.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`):**
  - Extend `AgentDefinitionSchema` with optional `mcp_tools` (`{ server, allow }[]`) strictly validated as a subset of the bound Role's `mcp_tools` allowlist (`mcp_tools: []` explicitly disables external MCP for lightweight fast-path Agents; omitted preserves Role default).
  - Apply effective tightened `mcp_tools` when executing an Agent-bound task so `generic_agent` exposes only the narrowed subset and `pi_worker` avoids unnecessary `role_uses_mcp_tools` fallbacks when narrowed to `[]`.
  - Keep `Role` as the sole owner of `data_policy`, `sandbox_profile`, `permission_tier`, and maximum MCP grant ceiling.
- [x] **P33.3 Verification & Security Regression Gate (`tests/unit/p33-mcp-scoping-and-guards.test.ts`, `scripts/run-tests.mjs`):**
  - Verify tighten-only subset resolution, wildcard parent Role handling, `[]` disable path, widening rejection, MCP call deduplication, consecutive-failure circuit breaking, MCP call ceiling, final-tool-turn wrap-up hint, and `pi_worker` no-fallback behavior when narrowed to `[]`.
  - Register `tests/unit/p33-mcp-scoping-and-guards.test.ts` in `SECURITY_TEST_FILES`.
- [x] **P33.4 Dashboard Agent Studio MCP Subset Picker *(Delivered in P39.2)*:**
  - Exposed granular Agent `mcp_tools` mode (`inherit` / `subset` / `none`) and per-server allowlist controls inside Agent Studio, strictly bounded by the parent Role's MCP ceiling.

### Acceptance

- An Agent cannot widen its Role's `mcp_tools` allowlist (fails closed on save and dispatch).
- Setting `agent.mcp_tools: []` exposes zero external MCP tools and avoids `pi_worker` `role_uses_mcp_tools` fallback.
- Identical repeated MCP calls are served from per-run cache; 2 consecutive failures trip the per-tool circuit breaker; hitting the MCP call ceiling stops further external MCP calls without aborting final artifact delivery; final tool turn injects the wrap-up reminder.
- `npm run typecheck`, `npm run build`, `tests/unit/p33-mcp-scoping-and-guards.test.ts`, `npm run test:runner`, `npm run test:security`, and `git diff --check` pass.

---

## 11p. P34 — Workflow Execution Hardening & Benchmark Reference Workflow

**Status:** Core complete — 2026-12-26 (directly unblocks realigned **P16 `topic-to-narrated-video@2.0.0`**; live multi-node narrated-video run remains a follow-on acceptance step).

**Goal:** eliminate the real execution gaps exposed by `topic-to-narrated-video@1.0.0` and run `wfr_mxyu52ce_a3a6f264` — unrendered `{{...}}` templates, the hidden 25s `max_wait_seconds` clamp that marked `running` stages as failed (`dispatched_unknown_replay_blocked`), redundant `edges`/`dependsOn` dual authoring, missing prompt variable / output-contract checks, and lack of stage-level P33 `maxTurns`/`mcpTools` controls.

### Work Items

- [x] **P34.1 Safe template interpolation & async polling (`dispatcher/core/workflow-template.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`):**
  - Implement safe `{{inputs.x}}`, `{{$input.x}}`, `{{x}}`, `{{nodes.<id>.<field>}}`, and `{{$node.<id>.<field>}}` rendering with prototype-traversal blocking and unresolved-token reporting.
  - Poll `queued`/`running` dispatched tasks asynchronously via `getTaskAsync(runId)` up to full `node.timeoutSeconds` (fixing the 25s `policy.ts` `max_wait_seconds` clamp that killed long-running stages).
  - Persist `taskRunId` onto `stageState` immediately upon dispatch so future reconcile/resume logic can inspect real remote status.
- [x] **P34.2 Output contract visibility & static template/mapping validation (`dispatcher/pro/workflow-definition.ts`, `dispatcher/core/workflow-coordinator.ts`):**
  - Auto-derive `edges` from `dependsOn` when `edges` is omitted (single-source-of-truth `dependsOn`).
  - Statically validate `{{...}}` prompt template variables and both `$input.*`/`inputs.*` and `$node.*`/`nodes.*` `inputMappings`.
  - Emit structured `workflow_stage_output_contract_mismatch` events when an agent stage succeeds without returning declared `outputFields`.
- [x] **P34.3 Stage-level P33 controls (`dispatcher/pro/workflow-definition.ts`, `dispatcher/core/workflow-coordinator.ts`):**
  - Add optional validated `maxTurns` and tighten-only `mcpTools` fields on `WorkflowNodeDefinitionV1` and capture them in run `stageBindings`.
- [x] **P34.4 Benchmark reference workflow & verification (`workflows/topic-to-narrated-video.v2.json`, `tests/unit/p34-workflow-benchmark.test.ts`):**
  - Author fleet-portable `topic-to-narrated-video@2.0.0` (no hardcoded `allowedNodes` or `backend.summary.health == "ready"`, explicit `runtimeDependencies`, deterministic `validate_deck_spec` gate).
  - Verify end-to-end with unit/integration tests covering template safety, static validation, `edges` auto-derivation, async polling beyond 25s, and full `validateWorkflowDefinitionV1()` acceptance.

---

## 11q. P35 — Resident & Scheduled Agents (Sleep–Wake Trigger Engine, Zero-Token Preflight & Persistent Agent Memory)

**Status:** Complete — 2026-12-26 (verified across 122 `--security` files).

**Goal:** evolve KestrelDock from a purely request-driven dispatcher into a 24/7 digital-worker platform using a **Sleep–Wake** event/schedule architecture (zero idle LLM loops, zero-token deterministic preflight gates, durable SQLite schedules and agent memory/watermarks, daily run/token caps, consecutive-failure circuit breaking, and full REST/MCP/CLI/Dashboard observability).

### Work Items

- [x] **P35.1 Durable SQLite schema & repositories (`dispatcher/core/store/schema.ts`, `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/state-store.ts`):**
  - Add `agent_schedules` (cron/interval/event trigger config, target `'agent' | 'workflow'`, optional `preflight_tool`, `memory_namespace`, `overlap_policy`, `misfire_policy`, `max_daily_runs`, `daily_token_budget`, `max_consecutive_failures`, `circuit_state`, `next_run_at`, tenant isolation), `agent_schedule_runs` (bounded execution & preflight-skip audit history), and `agent_memory_entries` (namespaced `cursor` / `episodic` / `semantic` persistent memory with TTL, size/count bounds, and secret redaction).
- [x] **P35.2 Zero-dependency Cron parser & Sleep–Wake `AgentScheduleService` (`dispatcher/core/cron-parser.ts`, `dispatcher/core/agent-scheduler.ts`, `dispatcher/core/dispatcher.ts`):**
  - Implement strict 5-field cron validation and next-fire computation (`computeNextCronDate`), rejecting invalid expressions fail-closed.
  - Build Hub-owned `AgentScheduleService` with unref'd background tick loop, restart-safe `misfire_policy` (`skip_stale` / `run_once`), single-execution overlap guard (`skip` / `cancel_previous`), daily run cap, consecutive-failure circuit breaker + reset, zero-token `preflight_tool` short-circuit (`should_wake: false` → `preflight_skipped`), automatic memory/cursor injection & post-run episodic/cursor persistence, manual `triggerNow()`, and `emitScheduleEvent()` event hooks.
- [x] **P35.3 REST API, Auth ACL, MCP tools, CLI & Web Dashboard (`dispatcher/web/routes/schedules.ts`, `dispatcher/web/auth.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/mcp-tool-groups.ts`, `dispatcher/cli/index.ts`, `dispatcher/web/ui/views/schedules.ts`):**
  - Expose `/api/schedules` CRUD, trigger, reset-circuit, run history, and `/api/agent-memory/:namespace` endpoints with `safeDecodePathSegment` and tenant isolation.
  - Register MCP tools (`list_schedules`, `manage_schedule`, `trigger_schedule`, `get_agent_memory`, `put_agent_memory`) in `workflow` group and update `role-groups.test.ts` (81 tools).
  - Add `kdk schedule` and `kdk memory` CLI subcommands and a dedicated Dashboard view showing schedule state, next wake time, preflight skip rate, circuit breaker controls, manual wake-now, and memory inspector.
- [x] **P35.4 Verification & security regression gate (`tests/unit/p35-agent-scheduler.test.ts`, `tests/integration/p35-schedules-api.test.ts`, `scripts/run-tests.mjs`):**
  - Verify cron parsing/invalid syntax rejection, zero-token preflight skip, daily budget cap, consecutive-failure circuit open/reset, overlap policy, memory/cursor persistence & redaction, manual wake-now, and REST/MCP integration.

---

## 11r. P36 — Agent Differentiation Profiles, Multi-Agent Competition (`compete`) & Maker–Checker Feedback Loops

**Status:** Complete — 2026-12-26 (verified across 122 `--security` files).

**Goal:** turn Agents from thin Role aliases into distinct cognitive specialists (`persona_overlay`, `reasoning_style`, `model_tier`, `memory_namespace` — strictly tighten-only over Role permissions) and introduce bounded multi-agent competition (`compete` Best-of-N + deterministic filter + Judge/Synthesizer) and automatic Maker–Checker critic feedback injection, feeding outcomes back into `agent-routing.ts`.

### Work Items

- [x] **P36.1 Differentiated Agent profiles (`dispatcher/core/agent-registry.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`):**
  - Extend `AgentDefinitionSchema` with optional `persona_overlay` (bounded, tighten-only), `reasoning_style` (`balanced | exploratory | conservative | adversarial`), `model_tier` (`fast | balanced | deep_reasoning`), `focus_bias`, and `memory_namespace` (auto-injecting scoped memory into agent prompts without ever widening Role permissions or `data_policy`).
- [x] **P36.2 Workflow `compete` node & Maker–Checker feedback injection (`dispatcher/pro/workflow-definition.ts`, `dispatcher/pro/workflow-runtime-policy.ts`, `dispatcher/core/workflow-platform-hook.ts`, `dispatcher/core/workflow-coordinator.ts`):**
  - Add Workflow node kind `compete` (`candidates[]`, `selectionStrategy: 'first_verified' | 'judge_best' | 'synthesize'`, `judgeAgentId` / `judgeRoleId`, `rubric`, `maxConcurrent`) to run 2–6 heterogeneous candidates in parallel, filter deterministically, and select or synthesize the winning result.
  - Enhance `quality_gate` rework loops so structured blocking reasons (`reworkFeedback`) are automatically injected into the next rework round's prompt.
- [x] **P36.3 Competition metrics & quality-weighted routing feedback (`dispatcher/core/agent-routing.ts`):**
  - Record competition outcomes in `workflow_compete_completed` events and add bounded `[-5, +5]` `computeCompetitionQualityBonuses` + `qualityBonusByAgentId` tie-breaking into `planAgentRoute()` without ever overriding hard capability/security requirements.
- [x] **P36.4 Verification (`tests/unit/p36-agent-profiles-and-compete.test.ts`, `scripts/run-tests.mjs`):**
  - Verify tighten-only profile injection, `first_verified` early-stop, `judge_best` & `synthesize` selection, Maker–Checker rework feedback injection, and quality-metric routing bonuses.

---

## 11s. P37 — Shared Blackboard Collaboration & Dynamic Supervisor Delegation

**Status:** Complete — 2026-12-26 (verified across 122 `--security` files).

**Goal:** eliminate parallel stage blind-writing conflicts through a workflow-scoped CAS Shared Blackboard (`blackboard_json`) and unlock runtime bounded delegation (`delegate_subtask`) gated by P14.3 `ProAgentExecutionFabric.evaluateDelegation()`, with full collaboration-tree observability in the Dashboard.

### Work Items

- [x] **P37.1 Workflow Shared Blackboard with CAS optimistic locking (`dispatcher/core/store/schema.ts`, `dispatcher/core/store/workflow-repository.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/adapters/generic-agent.ts`):**
  - Persist bounded (`<= 64 KiB`), secret-redacted, versioned `blackboard_json` per workflow run and expose scoped `blackboard_read` / `blackboard_patch` tools (with expected-version CAS conflict detection and per-stage `blackboardWriteNamespaces` allowlists) to parallel agent stages via trusted `DispatchRuntimeOptions`.
- [x] **P37.2 Runtime Supervisor `delegate_subtask` tool (`dispatcher/adapters/generic-agent.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/core/dispatcher.ts`):**
  - Expose controlled `delegate_subtask` (opt-in via trusted `DispatchRuntimeOptions.allowRuntimeDelegation`, hard per-run cap `<= 6`, enforced by P14.3 `delegateChildTask()` with bounded depth `<= 2`, budget carving, tighten-only scope, and unified `traceId` lineage).
- [x] **P37.3 Dashboard collaboration tree & blackboard/debate inspector (`dispatcher/web/routes/workflows.ts`, `dispatcher/web/auth.ts`, `dispatcher/web/ui/views/workflows.ts`):**
  - Expose `GET/PATCH /api/workflow-runs/:runId/blackboard` and `GET /api/workflow-runs/:runId/collaboration` with tenant isolation and render the Collaboration, Competition & Blackboard panel in Workflow Studio.
- [x] **P37.4 Verification (`tests/unit/p37-blackboard-and-delegation.test.ts`, `scripts/run-tests.mjs`):**
  - Verify CAS conflict handling, 64 KiB cap, secret redaction, namespace write enforcement, `GenericAgentAdapter` blackboard & delegation tool execution, REST endpoints, and Workflow Studio client script syntax.

---

## 11t. P38 — Dashboard Agent Command Center, Collaborative Workgroups (Teams) & Multi-Team Arena

**Status:** Complete — 2026-12-26 (verified across 124 `--security` files and live `kdk-web` smoke check).

**Goal:** provide a first-class internal Web Dashboard workspace where operators can create/edit/specialize Agents (full P33/P36 controls), converse with and assign tasks to individual Agents or multi-Agent Workgroups via a chat-style console, compose reusable Agent Teams (`collaborative` / `pipeline` / `debate` / `supervisor`), and run head-to-head Multi-Team Arena competitions on the same task with Judge evaluation and human winner selection.

### Work Items

- [x] **P38.1 Full Agent Studio P33/P36 editor (`dispatcher/core/agent-registry.ts`, `dispatcher/web/routes/agents.ts`, `dispatcher/web/ui/views/agent-studio.ts`):**
  - Persist and expose `persona_overlay`, `reasoning_style`, `model_tier`, `focus_bias`, `memory_namespace`, `preferred_worker`, `network_scope`, and tighten-only `mcp_tools` subset controls in Agent Studio, plus one-click `Chat / Assign Task` jump into Command Center.
- [x] **P38.2 Durable Agent Teams, Team Runs, Multi-Team Arena & Chat Threads (`dispatcher/core/store/schema.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/dispatcher.ts`):**
  - Add SQLite tables `agent_teams`, `agent_team_runs`, and `agent_chat_messages` with tenant isolation and secret redaction.
  - Implement `AgentTeamService` supporting 4 coordination modes (`collaborative`, `pipeline`, `debate`, `supervisor`), parallel Multi-Team Arena execution with Judge/deterministic scoring and human winner selection (`pickWinner`), and multi-turn conversational chat threads across single Agents, Teams, and Arenas.
- [x] **P38.3 REST APIs & Dashboard Command Center UI (`dispatcher/web/routes/teams.ts`, `dispatcher/web/auth.ts`, `dispatcher/web/ui/views/command-center.ts`, `dispatcher/web/ui.ts`, `dispatcher/web/ui/i18n.ts`):**
  - Expose `/api/teams*`, `/api/team-runs*`, and `/api/agent-chat*` with `safeDecodePathSegment` and tenant ACL.
  - Add dedicated **Command Center (Agent 对话与团队)** Dashboard view (`Workspace` domain, 15th Dashboard view) integrating Conversational Chat/Dispatch, Visual Workgroup Team Builder, and Side-by-Side Multi-Team Arena comparison.
- [x] **P38.4 Verification (`tests/unit/p38-agent-teams-and-arena.test.ts`, `tests/integration/p38-command-center-api.test.ts`, `scripts/run-tests.mjs`):**
  - Verify team CRUD, all coordination modes, parallel multi-team Arena + Judge + human winner pick, multi-turn chat persistence, Agent Studio full profile PUT, and Dashboard client script compilation.

---

## 11u. P39 — Full-Stack Agent Customization in Dashboard (Soul + Base Preview, Agent-Scoped Skills, Granular MCP Subset Picker & Persistent Memory Loop)

**Status:** Complete — 2026-12-26 (verified across unit tests, 125-file `--security` regression gate, and real Chromium E2E with live cross-node memory recall on `mac-m5`).

**Goal:** enable operators creating and editing Agents in the Web Dashboard to configure **Soul overlay (with base Role `SOUL.md` preview)**, **Agent-scoped shared Skills (tool-checked & budget-bounded)**, **granular tighten-only MCP server/tool subsets (closing P33.4)**, and **end-to-end Persistent Memory (inline Memory Inspector + automatic chat/team memory consolidation + cross-node propagation)** without ever widening parent Role permissions.

### Work Items

- [x] **P39.1 Agent-scoped shared Skills (`dispatcher/core/registry.ts`, `dispatcher/core/agent-registry.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/core/dispatcher/agent-operations-service.ts`, `dispatcher/web/routes/agents.ts`):**
  - Added `RoleRegistry.resolveSkillsForRole(role, skillIds)` reusing P32 frontmatter parsing, `required_tools ⊆ role.tools` fail-closed enforcement, and `MAX_ROLE_SKILLS_TOTAL_BYTES` (32 KiB) combined budget.
  - Extended `AgentDefinitionSchema` with optional `skills?: string[]`, validated on `registerAgent()`/`upsertAgent()`, exposed via `/api/agents/catalog` & `PUT /api/agents/:id`, and merged into `effectiveExecRole.skillContents` at local runtime as well as bounded remote task context in `prepareRemoteDispatch`.
- [x] **P39.2 Granular MCP subset persistence, Chat/Team Memory Auto-Consolidation & Cross-Node Propagation (`dispatcher/core/agent-registry.ts`, `dispatcher/web/routes/agents.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/agent-scheduler.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`):**
  - Supported tri-state `mcp_tools` update semantics (`null` = inherit Role default, `[]` = disable external MCP, `[...]` = tighten-only subset).
  - Auto-consolidated completed single-Agent chats and Team member runs into the Agent's `memory_namespace` (`episodic` summary + optional `cursor_updates` / `memory_updates` from structured output).
  - Propagated Hub-side Agent Soul overlay, persistent memory entries, and extra shared skills into federated remote dispatch payloads (while still stripping `agent_id` so remote workers independently enforce canonical Role policy), and fixed platform-wide `tenantId: null` propagation in `AgentTeamService` & `AgentScheduler` so local memory entries are never hidden by synthetic principal-derived tenant IDs.
- [x] **P39.3 Full-Stack Agent Studio UI (`dispatcher/web/ui/views/agent-studio.ts`):**
  - Added collapsible read-only base Role `SOUL.md` preview paired with the Agent Soul overlay editor.
  - Added shared Skill picker (highlighting inherited skills, disabling tool-incompatible skills, with inline Markdown preview).
  - Added granular MCP subset picker (`inherit` / `subset` / `none`) driven by the bound Role's authorized MCP ceiling.
  - Added inline **Persistent Memory Manager** panel right inside Agent Studio (list, add `semantic`/`cursor`/`episodic`, delete, and clear entries for the Agent's `memory_namespace`).
- [x] **P39.4 Verification (`tests/unit/p39-agent-full-customization.test.ts`, `scripts/run-tests.mjs`, live Chromium E2E):**
  - Verified Agent-level skill tool-check rejection & runtime prompt injection, tri-state MCP subset update, chat memory auto-consolidation, cross-node federated Soul/memory/skill propagation (5/5 unit tests + 125-file `--security` gate), and full real-Chromium Dashboard E2E including live cross-node memory recall on `mac-m5` (`6/6 PASS`, 0 JS/console/HTTP errors).

---

## 11v. P40 — Bidirectional Agent ↔ Workflow Synergy (Cross-Node Blackboard Sync, Workflow→Agent Memory Consolidation, Allowlisted `invoke_workflow` Tool & Workflow `team` Stage)

**Status:** Complete — 2026-12-26 (verified across unit & integration tests, 127-file `--security` regression gate, and live multi-node + real Chromium E2E across `kdk-hub`, `gcp-us`, and `mac-m5`).

**Goal:** close the loop between deterministic **Workflows** (DAG governance, retries, budgets, approvals, artifacts) and autonomous **Agents / Workgroups** (Soul, Skills, Persistent Memory, conversational Command Center, multi-Agent debate/collaboration) so both paradigms compose seamlessly across the entire federated fleet under strict fail-closed security invariants.

### Core Security & Architectural Invariants

1. **Zero Privilege Widening:** Agent-initiated workflow invocations and Workflow-invoked Teams remain strictly bounded by existing Role permissions, `data_policy`, Tenant ACL, and workflow approval gates; an Agent may only invoke workflows explicitly listed in its allowlist (`allowed_workflows`) and already `published` in the caller's Tenant scope.
2. **Bounded Recursion & Cost Guardrails:** Nested `Agent → Workflow → Agent/Team → Workflow` chains enforce a hard `maxWorkflowNestingDepth` (default `2`, max `3`), carry parent `traceId`/`parentRunId` in trusted `auditContext`, and forbid self-recursing on an already-active `workflowId` in the current call stack.
3. **Hub-Authoritative Blackboard CAS & Namespace Enforcement:** Remote federated worker nodes never receive direct SQLite write credentials; Hub injects a bounded read-only Blackboard snapshot at dispatch time and validates/merges remote `blackboard_patches` back on Hub against `blackboardWriteNamespaces` + 64 KiB cap + CAS version checks.
4. **Unified Cross-Surface Memory:** An Agent's `memory_namespace` is shared across Command Center chats, Team runs, Resident Schedules, AND Workflow `agent`/`compete` stages, with identical tenant scoping (`tenantId: null` for platform-wide local mode, strict `tenantId` match in multi-tenant mode).

### Work Items

- [x] **P40.1 Cross-Node Shared Blackboard Sync & Workflow → Agent Memory Consolidation (`dispatcher/core/agent-memory-consolidator.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/agent-team-service.ts`):**
  - Extracted shared `consolidateAgentMemoryEntry()`, `extractBlackboardPatchesFromOutput()`, and `buildRemoteBlackboardContextText()` helpers reused by `AgentTeamService` and `WorkflowCoordinator`.
  - Automatically consolidated completed Workflow `agent` and `compete` stages into the bound Agent's `memory_namespace` (`wf_*` episodic summary + structured `memory_updates` / `cursor_updates`).
  - Injected bounded (≤ 8 KiB) read-only Hub Blackboard snapshots + allowed write namespace contracts inside `TaskExecutionEngine.prepareRemoteDispatch`, and atomically merged returned `blackboard_patches` on Hub via CAS retry (up to 3 attempts) enforcing `blackboardWriteNamespaces` and 64 KiB cap.
- [x] **P40.2 Allowlisted `invoke_workflow` & `get_workflow_run` Runtime Tools for Agents (`dispatcher/core/agent-registry.ts`, `dispatcher/core/types.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/adapters/generic-agent.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/web/routes/agents.ts`):**
  - Extended `AgentDefinitionSchema` with optional `allowed_workflows?: string[]` (canonical workflow IDs, max 16, disabled fail-closed by default), tri-state `null` reset in `upsertAgent()`, and exposure via `/api/agents/catalog` & `PUT /api/agents/:id`.
  - Wired fail-closed `invokeWorkflowForAgent()` / `getWorkflowRunSummaryForAgent()` gate enforcing `allowed_workflows`, `published` state, Tenant ACL, nesting depth (`< 2`), and recursion cycle detection; exposed native `invoke_workflow` & `get_workflow_run` tools in `GenericAgentAdapter` PLUS Hub-validated remote `invoke_workflow_request` handoff in `AgentTeamService.sendChatMessage`, surfacing `linkedWorkflows` with `awaitingApprovalStage` & `approvalContext` directly on chat messages.
- [x] **P40.3 Workflow `team` Stage (`kind: 'team'`) (`dispatcher/pro/workflow-definition.ts`, `dispatcher/pro/workflow-runtime-policy.ts`, `dispatcher/core/workflow-platform-hook.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/dispatcher.ts`):**
  - Added `'team'` to `WorkflowNodeKind` (`teamConfig: { teamId, modeOverride?, targetNode?, maxDurationSeconds? }`, `NODE_KIND_DEFAULT_IDEMPOTENCY.team = 'non_idempotent'`) with strict schema validation and fail-closed canonical `PermissionTier` (`read < write < execute < deploy < admin`) ceiling enforcement across all team members.
  - Delegated execution to `AgentTeamService.runTeamTask()` (with `modeOverride`, Blackboard snapshot injection, per-member memory consolidation, and Hub CAS merging of member `blackboard_patches`).
- [x] **P40.4 Dashboard UI Integration (`dispatcher/web/ui/views/agent-studio.ts`, `dispatcher/web/ui/views/command-center.ts`, `dispatcher/web/ui/views/workflows.ts`):**
  - **Agent Studio:** added **Allowed Workflows (`allowed_workflows`)** multi-select picker backed by published workflows.
  - **Command Center:** rendered inline **Linked Workflow Status & Approval Cards** inside assistant chat bubbles with live **Approve / Reject / Refresh** controls wired directly to `/api/workflow-runs/:runId/stages/:stageId/approve`.
  - **Workflow Studio:** added `team` & `compete` stage labels, SVG DAG colors, kind selector options, and Team Stage Inspector controls (`teamId`, `modeOverride`, `taskPrompt`).
- [x] **P40.5 Security Regression Gate & Live Multi-Node Fleet Verification (`tests/unit/p40-agent-workflow-synergy.test.ts`, `tests/integration/p40-synergy-api.test.ts`, `scripts/run-tests.mjs`):**
  - Promoted 2 new P40 test suites into `SECURITY_TEST_FILES` (127 files, 0 failures) + 16/16 runner tests.
  - Verified live on `kdk-hub` + `gcp-us` + `mac-m5` + real headless Chromium (`5/5 PASS`, 0 JS/console/HTTP errors): Agent Studio `allowed_workflows` save, live cross-node `kind: 'team'` (`gcp-us`) → custom `agent` (`mac-m5`) → `approval` (`gcp-us`) workflow execution, automatic `wf_*` episodic memory consolidation from `mac-m5`, and immediate cross-node recall of that workflow memory during a follow-up chat on `gcp-us`.

---

## 11w. P41 — Conversation-First Web Dashboard v3 (Vite + Preact + TypeScript Static Control Plane)

**Status:** Complete — 2026-12-27 (`P41.1`–`P41.5` and full v2 parity Phases 1–4B delivered; v3 is the sole dashboard at `/`, legacy v2 code deleted and `/legacy` reduced to a 302 bookmark redirect).

**Goal:** retire the 15,916-line inline template-string Dashboard (`dispatcher/web/ui*.ts`) and deliver a modern, **Conversation-First (Claude/ChatGPT-style)** bilingual Web Control Plane built at compile time with **Vite + Preact + TypeScript** into pure static assets (`dist/web/`). Keep runtime deployment 100% zero-bundler on VPS nodes while replacing the 4-layer stacked topbars and 15 fragmented tabs with an immersive full-screen conversation canvas, unified **Action Inbox** (Workflow 3-Gate + Writer Diff + Ops approvals), slide-over **Context/Artifact Drawers**, `⌘K` Command Palette, and dedicated on-demand workbenches for Workflows, Agents/Teams/Schedules, Fleet Ops, and Settings.

### Core Security & Architectural Invariants

1. **Zero Runtime Build Dependencies on Nodes:** Vite/Preact/TypeScript are strictly `devDependencies` compiled during `npm run build` / GitHub Actions `release.yml` into `dist/web/` (included in `package.json` `files` and `kestreldock-v*-universal.tar.gz`). VPS hosts serve static assets directly from `dispatcher/web/server.ts` with zero Node build tooling at runtime.
2. **Hardened Static Asset Serving & Auth Parity:** `dispatcher/web/server.ts` serves `dist/web/` under strict canonical path confinement (`resolveRealPathOrAncestor`, rejecting traversal/symlinks), `X-Content-Type-Options: nosniff`, strict CSP (`script-src 'self'`, zero `unsafe-inline` scripts), and full parity with `/auth/session`, `/auth/login`, `/auth/session/end`, Bearer auth, and multi-tenant ACL.
3. **100% Backward-Compatible REST APIs:** All existing `/api/*` endpoints remain untouched or strictly additive; no security check, approval gate, or tenant boundary may be weakened in the UI rewrite.
4. **Zero XSS by Construction:** Replace raw HTML string concatenation with Preact JSX auto-escaping, safe Markdown/code rendering without `dangerouslySetInnerHTML` on untrusted worker output, and authenticated artifact streaming.

### Phased Delivery Plan (`P41.1`–`P41.5`)

- [x] **P41.1 Phase 1 — Static Build Pipeline, App Shell v3 & Design System (`web/`, `vite.config.ts`, `dispatcher/web/static-assets.ts`, `dispatcher/web/server.ts`, `package.json`):**
  - Scaffold `web/` (Vite + Preact + TypeScript + CSS Modules / OKLCH design tokens for light/dark themes, `14px` readable typography, `tabular-nums`, `@container` queries, `scrollbar-gutter: stable`, bilingual `zh`/`en` i18n store).
  - Wire `npm run build:web` into `npm run build` and verify `dist/web/` packaging inside `scripts/deploy/build-artifact.mjs` & `npm pack`.
  - Upgrade `dispatcher/web/server.ts` to serve `dist/web/` static assets safely (path containment, CSP, immutable hashed asset caching) with the remote Bearer login gate (`/auth/session` + `/auth/login`).
  - Deliver the **Conversation-First App Shell**: collapsible left conversation rail (`248px` / `60px`), single-row `48px` minimalist topbar (node scope pill + collapsible Fleet Health popover + update indicator — eliminating the 4-layer header stack), global `⌘K` `<dialog>` Command Palette, and non-blocking right-hand **Inspector / Artifact Slide-Over Drawer**.
- [x] **P41.2 Phase 2 — Immersive Conversation Home, Omni-Composer & Unified Action Inbox (`web/src/features/chat/`, `web/src/features/artifacts/`, `web/src/components/InspectorDrawer.tsx`, `dispatcher/web/routes/tasks-traces.ts`):**
  - Build the new default **Conversation Home** centered for focused reading (`760px–820px` stream) with persistent multi-turn threads, session/project grouping, search, rename, and safe delete/quarantine preview.
  - Deliver **Omni-Composer**: unified prompt bar supporting `@Agent` / `@Team` / `/workflow` mentions, `#Project` workspace attachment, mode toggle (Single Agent / Team / Compete Arena / Workflow Run), and one-click prompt presets.
  - Render **Rich Inline Cards** in the conversation stream: live Workflow Stage Steppers (node + elapsed time + SSE updates without losing input focus), inline **3-Gate Workflow Approval Cards** (`approvalContext` review summary, `Approve / Redo Stages / Reject`), inline **Writer Patch Diff Cards**, and clickable deliverable chips opening the right-hand **Artifact Preview Drawer** (Markdown, code diff, PPT preview grid, native `<video>` MP4 playback, SRT/file download).
  - Deliver the unified **Action Inbox** (pinned badge in the left rail + slide-over triage queue aggregating all pending Workflow gates, Writer worktree diffs, and guarded Ops proposals).
- [x] **P41.3 Phase 3 — Workflows Workbench & Agents/Teams/Schedules Studio (`web/src/features/workflows/WorkflowsWorkbench.tsx`, `web/src/features/agents/AgentsWorkbench.tsx`):**
  - **Workflows Workbench**: clean **Run & Deliver** mode by default (catalog + parameterized run launcher + artifact gallery), with an on-demand **Full-Screen Visual DAG Studio** (stage palette + interactive SVG DAG canvas + right property inspector supporting `agent`, `worker_tool`, `team`, `compete`, `quality_gate`, `approval`), `.kdkwf` sanitized export & 3-step quarantine import wizard, and Hub↔node `sync-tools` / `pull-tool`.
  - **Agents, Teams & Schedules Workbench**: unified hierarchy (`Role Templates` → `Custom Agents` with Soul editor, shared `roles/_skills/` picker, Agent-level MCP subset & call budget, inline Persistent Memory manager, `allowed_workflows` → `Teams & Side-by-Side Compete Arena` → visual Cron `Schedules`).
- [x] **P41.4 Phase 4 — Fleet Ops, Settings Drawer & SSE Incremental Sync (`web/src/features/fleet/FleetWorkbench.tsx`, `web/src/features/settings/SettingsWorkbench.tsx`, `dispatcher/web/server.ts`):**
  - **Fleet Control Center**: at-a-glance **3-Tier Health Matrix** (`Node / Tool / Worker` indicators, hardware profile, live model slot utilization bars, circuit reset), guided **Managed Release Upgrade Wizard** (Hub cache status, dry-run preview, live per-node progress), plus integrated Incidents, Metrics charts, and Storage forecast/retention.
  - **Settings Workbench**: clean sectioned configuration for Model Pools & Multi-Key Rotation, External CLI/ACP Workers (with L1/L2/L3 smoke test), MCP Servers, Projects, and Remote Gateway/OAuth clients.
  - Replace full-DOM re-renders with fine-grained SSE state stores (preserving scroll position and active form inputs) and remove legacy `dispatcher/web/ui/views/*.ts` template-string views once 100% feature parity is verified.
- [x] **P41.5 Security Regression Gate & Live Acceptance (`tests/integration/p41-dashboard-v3.test.ts`, `scripts/run-tests.mjs`):**
  - Verify static asset path-traversal rejection, CSP headers, remote auth gate, zero console/runtime errors, and live end-to-end Chromium acceptance across Conversation Home, Unified Action Inbox (Workflow approval + Writer diff), Workflow DAG Studio, Agent/Team Studio, and Fleet Upgrade on `kdk-hub`.

### v3 全量替代 v2 分阶段路线（Operator-approved 2026-12-27，spec：`docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md`）

> 终点已达成（2026-12-27）：v3 覆盖全部 17 个 v2 视图模块，操作员完成 P4A 浏览器验收并批准进入 Phase 4B；`dispatcher/web/ui.ts`、`dispatcher/web/ui/`、`/legacy` HTML 服务与全部前端旧版跳转链接均已删除，`/legacy` 仅保留 302 书签跳转。

- [x] **Phase 1 — 防丢数据修复与智能体/团队核心对齐（2026-12-27 合入本地 `main`，BUG-039、BUG-040）**：Role `mcp_tools` 精确子集保留、MCP `cwd`/超时字段往返、Worker L1/L2 与 L3 分离、Agent `owner`/`version`/`compatibility`/`chat_exposure`、团队与 Arena 完整编辑与运行详情弹窗、定时任务全字段编辑/触发/熔断/记忆、对话运行时委派与内嵌审批/Arena 卡片、Role 技能预览与 `highlightCapability` 跳转。全量 1157 pass、安全门禁 896 pass 及实机 32 项断言通过。
- [x] **Phase 2 — 模型与设置完整编辑器（2026-12-27 合入本地分支 `feat/v3-phase2-models-settings`，BUG-041）**：
  - `模型池`：7 个后端预设、完整创建/编辑弹窗（密码框绝不预填掩码、`is_local`/`api_key_env` 始终按类型提交、`models` 不随表单覆盖、Key 池增删改与按 id 保密钥、`compat`/`probe` 字段、草稿测试）、后端连接测试/删除引用错误原文展示/Profile override 恢复默认、`全部探测`、模型目录合并去重与过滤/启停/单模型与批量探活/快速能力绑定（先拉最新配置再合并保留其它槽位与 fallbacks）、完整能力绑定（backend/model/reasoning_mode/fallbacks）与 `allow_cloud_for_builtin_roles` 编辑、Role 跳转 `highlightCapability` 高亮聚焦。
  - `外部 Worker`：完整 CRUD 与预设预填、`inference_mode` 三态及 `unclassified_legacy` 兼容（强制耦合不变量与 `null` 清除旧 `backend/model_id`）、`env`/`auth_check` 往返保护、启停 PATCH、L1/L2 与 L3 独立结果展示、组/角色批量绑定解绑（含 `default_allowed_workers` 徽标）。
  - `MCP`：完整管理迁入 Settings，预设新建、PATCH 启停、`cached_tools` 展开查看、测试连接结果与工具发现刷新、`config_path` 展示、`idle_ttl_seconds` 空值一致性修复；`McpServerFormModal` 支持可选预设并继续供 Agent 表单复用。新增 18 个纯模型单测全部纳入安全门禁（`npm test` 1175 pass、`test:security` 914 pass）。
- [x] **Phase 3 — Agent 版本治理、Catalog 就绪与运行质量观测、Route Simulator（2026-12-27 合入本地分支 `feat/v3-phase3-agent-governance-ops`，BUG-042）**：自定义 Agent 在 `AgentConfigForm` 内嵌 `基本配置 / 版本治理` 视图（切换不丢未保存草稿；新建禁用提示先保存、系统 overlay 隐藏；普通 Save 加覆盖当前版本/重置灰度提示）；版本列表展示 `owner`/`deprecation_note`/`compatible`/`rollout_candidate` 与激活/废弃保护，行内 3–512 字原因/说明校验与 `allow_deprecated` 支持，注册新版本严格符合 22 键 `AgentDefinitionSchema` 且不自动激活（高亮新行提示手动激活，owner 锁定激活 owner）；灰度策略支持清除/percentage/allowlist（预填剥离 `salt`、候选版本过滤、initiator 去重校验），版本审计事件分页加载。`AgentsWorkbench` 新增 `运行与质量` 子标签含四个分区：Agent Runs（完整筛选、详情弹窗含契约/计划/检查点/子运行跳转/产物下载/验证与恢复 JSON）、Catalog 就绪度（`verify=true` 实时校验、查看 Runs 联动、`links.quality_report` 联动、能力画像弹窗）、质量报告（严格 schema 参数边界校验、指标卡与 cohort 表格）与路由模拟器（修正 v2 错误字段名 `role/maxPermissionTier/requiredTools` 为后端真实 `task_class`/`required_tools`，候选详情与拒绝原因展示）。新增 13 个测试进 `SECURITY_TEST_FILES`（含真实 schema 校验测试），`npm test` 1188 pass / 0 fail、`test:security` 927 pass / 0 fail。
- [x] **Phase 4A — 剩余 v2 页面全量并入 v3（P4-A + P4-B + P4-C 已完成并合入本地 `main`，操作员人工浏览器验收已通过）**：新增顶层 `任务与工作`（`任务监控` / `会话管理` / `项目`），`节点与运维` 扩展为四标签（`节点与网关` / `升级与同步` / `告警与事件` / `指标与存储`），完成 P4-C Hub 节点上下文切换器联动与 17 视图逐项对照（`docs/dev/V3_V2_PARITY_CHECKLIST.md`）。验收期按操作员反馈完成 UX 收尾：全站列表统一分页（默认每页 10 条），任务/会话采用紧凑表格列表，工作流目录与项目改为**选项卡（Tab）切换**（移除选项卡内列表与项目底部分页条），Settings 移除旧 `projects` tab。
- [x] **Phase 4B — 退役并删除旧版 v2（2026-12-27 操作员明确批准后在分支 `phase4b-retire-v2` 完成，合入本地 `main`）**：提交 `7fdefeb`（`server.ts` `/legacy` 与 `/legacy/` 302 跳 `/`、`/` 缺 Vite 产物返回 503 `Dashboard v3 assets not built. Run npm run build.` 且带严格 CSP、无回退旧 HTML；`KESTRELDOCK_FAVICON_SVG` 迁入 `static-assets.ts`；删除 `dispatcher/web/ui.ts` 与 `dispatcher/web/ui/` 全部 22 个文件；同步解耦 26 个引用旧版 UI/`/legacy` 的测试文件并删除纯旧版字符串测试 `web-ui-modularization.test.ts`）、`a399941`（删除顶栏 `旧版 v2`、Settings `高级编辑 (旧版)` 与 `/legacy#nodes`、Fleet `旧版运维页 ↗` 全部链接；Settings 精简为 `模型池 | 外部 Worker | MCP` 三 tab 并移除 `projects` prop；清理 `legacyLink`/`phasePreviewNote`/`openLegacyWorkbench` i18n 键与 `wbFleet` 改为 `节点与运维`）、`5516392`（新增 v3 零 `dangerouslySetInnerHTML`/`innerHTML` XSS 结构守卫与 `SECURITY_TEST_FILES` 编译文件存在性守卫测试 `unit/dashboard-v3-retire-legacy.test.js` 进安全清单）。15 个集成测试文件用例数迁移前后全部零减少（仅替换内嵌 HTML 断言为 v3/302 断言，完整保留后端 API 断言）。全量回归、安全门禁与 6 工作区实机 Chrome E2E 通过，未 `git push`（待操作员指令）。

---

## 11x. P42 — Dynamic Runtime Subagents & Context Governance

**Status:** Complete — delivered 2026-12-28 via `feat/dynamic-subagents` merged into local `main` (not pushed to GitHub). Full `npm test` 1237 pass / 0 fail (6 expected skips), `npm run test:security` 980 pass / 0 fail (5 expected skips), independent whole-branch review Critical/Important findings fixed with TDD, real Chrome CDP E2E on local Dashboard. Design spec: `docs/superpowers/specs/2026-12-28-dynamic-subagents-and-context-design.md`; implementation plan: `docs/superpowers/plans/2026-12-28-dynamic-subagents-and-context.md`).

- [x] **P42.1 Runtime Subagent Instance Persistence & Ephemeral Registry Resolution (`store/schema.ts`, `subagent-instance-repository.ts`, `subagent-instance.ts`, `agent-registry.ts`):**
  - SQLite `subagent_instances` rows resolved on demand through `AgentRegistry.getAgent`/`getAgentVersion` (`source: 'ephemeral_instance'`, `chat_exposure: 'subagent'`), never written to `agents.yaml` or returned by `listAgents()`.
  - Tighten-only `agent_spec` validation (`persona_overlay`, `focus_bias`, `reasoning_style`, `model_tier`, `skills`, narrow `mcp_tools` subset, Role `allowed_workers` allowlist, `data_policy` never widened, no `soul` L1 overwrite, no default cross-run memory namespace); durable per-thread `instance_id` reuse across runs and restart recovery.
- [x] **P42.2 Token Governance for Multi-Agent Loops (`delegation-result-budget.ts`, `generic-agent.ts`):**
  - Bounded `delegate_subtask` tool return (`summary` ≤ 1500 chars, top 8 structured findings / compact preview, `run_id` report reference, hard `JSON.stringify` cap ≤ 6,000 chars; full result stays persisted on task record/artifacts).
  - Batched, idempotent stale tool output folding (`foldStaleToolMessages`, preserves `tool_call_id` pairing and array order, keeps recent tool outputs intact, preserves Role L1 prefix stability).
- [x] **P42.3 Policy-Gated Delegation & Confirmation Proposals (`delegation-runtime.ts`, `subagent-proposal-repository.ts`, `subagent-proposal-service.ts`):**
  - `subagent_policy` (`auto_review` default in chat, `always_ask`, `auto_all`); `auto_review` auto-executes only `write_access === 'none'` + `local_only` + builtin-worker delegations, everything else becomes a durable proposal card.
  - Atomic `pending → running/cancelled` claim prevents double execution; approval fans out bounded child runs (concurrency ≤ 3, max 6 items) and runs one synthesis continuation with `allowRuntimeDelegation: false`; `inline` declines subagents and continues inline; `cancel` runs nothing.
  - Thread deletion cascades to instances and proposals; cross-thread/cross-tenant `instance_id` reuse is denied.
- [x] **P42.4 Dashboard UX, Configuration & Auto-Review Trigger (`teams.ts` routes, `agents.ts` route, `AgentConfigForm.tsx`, `SubagentProposalCard.tsx`, `ConversationStage.tsx`, `App.tsx`):**
  - Inline proposal confirmation card beneath originating assistant message with item selection, live child run status/token polling, collapsible child reports, and synthesis reply appended automatically; `subagent_policy` select in Agent form for both custom Agents and overlays.
  - Deterministic code-inspection / plan-verification intent detection under `auto_review` enabling delegation and injecting parallel review delegation directive; new P42 suites added to `SECURITY_TEST_FILES`, full regression and real Chrome E2E gate.

---

## 11y. P43 — Chat Thread ↔ Execution Session Linkage (Plan B)

**Status:** Complete — delivered 2026-12-28 merged into `main` and released in `v0.13.0`. Full `npm test` 1261 pass / 0 fail (6 skips), `npm run test:security` 1004 pass / 0 fail (5 skips), real Chrome CDP E2E on local Dashboard verified bidirectional sync, isolated cleanup quarantine and linked-chat deletion. Spec: `docs/superpowers/specs/2026-12-28-chat-session-linkage-design.md`; plan: `docs/superpowers/plans/2026-12-28-chat-session-linkage.md`).

- [x] **P43.1 Per-thread 1:1 dedicated execution session binding (`cht_<sha256>`), central task assignment via `chatThreadId`, exact historical rebind of attributable tasks, `deleted_at` tombstone blocking late message resurrection:**
- [x] **P43.2 Bidirectional rename / archive / project sync between left sidebar threads and `任务与工作 → 会话管理` sessions (no recursion, cross-tenant fail-closed):**
- [x] **P43.3 Graded deletion (`chat_only` default, `cleanup` quarantine keeping task audit, `all` permanent with confirm-only dialog — full-title retyping later removed per operator UX direction) reusing `SessionDeletionService` on exact attributable tasks so shared `auto_day` siblings are never touched; optional include-chat on session deletion:**
- [x] **P43.4 Dashboard three-mode delete dialog with preview/blockers/cancel-background-tasks and Session Detail `同时删除聊天记录` checkbox; full regression and live Chrome E2E:**

---

## 11z. P44 — Dedicated Fleet Ops Agent & Automated Operations Workflows

**Status:** Merged into `main`, pushed to GitHub and released in **`v0.14.0`** (tag commit `4d13685`, 2026-12-28); Hub and 4 online managed VPS upgraded via Hub release cache — P44.1–P44.4 delivered; P44.5 (X-KestrelDock-Via/Hop multi-hop header propagation hardening) remains open follow-up. Spec: docs/superpowers/specs/2026-12-28-fleet-ops-agent-and-workflows-design.md; plan: docs/superpowers/plans/2026-12-28-fleet-ops-agent-and-workflows.md.

**Product Positioning:**
- Provide a dedicated **Operations Agent** (separate from `general-assistant`; no special built-in Hub query tool forced into daily chat) responsible for KDK network topology & node online status, Hub control-plane health (`kdk-hub` `8790` federation/MCP and local `8787` web API), compute/model worker & backend readiness, release version drift, storage/lifecycle hygiene, and guided remediation.
- Use **Hub-authoritative queries**, never mirror Hub's peers into a non-Hub node's `nodes.yaml` for querying purposes (mirroring couples query-plane topology with execution-plane task placement and creates misleading local-Hub labels). Prefer Hub `8790` MCP read-only tools (`list_nodes`, fleet/storage/readiness queries) with Hub node token referenced from secure config/env rather than embedded in prompts or shell command lines.

**Work Items (`P44.1`–`P44.5`):**
- [x] **P44.1 Ops Role / Agent Profile & Deterministic Query Tooling:** dedicated ops Role/Agent with bounded persona, read-first tool allowlist, MCP/env credential references, structured health snapshot schema, and deterministic probe helpers so the model never guesses non-existent CLI subcommands (e.g. non-existent `kdk hub list-nodes`). Treat non-zero shell exits carrying valid JSON (e.g. `fleet verify` exit 1 when a peer is offline) as structured data, and verify task goal completion separately from the last command's exit code. — *Implemented 2026-12-28 as the `ops/operator` role + `ops-assistant` system overlay (chat-isolated from `general-assistant`, `delegation_enabled: false`) with deterministic read-only `ops_query_*` chat tools (byte-capped 24 KiB results), Hub-authoritative `ops-hub.yaml` connection config (`saveOpsHubConnection` never stores the token inline), and `localOnly` approval-stage scope pin; no Hub tool added to general-assistant.*
- [x] **P44.2 Continuous Monitoring & Health Probes:** leverage P35 resident/scheduled Agent infrastructure (zero-token preflight where possible) to poll Hub health, peer `/federation/info`, layered readiness (node/tool/worker), version mismatches, circuit state, and storage/quarantine metrics; persist ops observations and deduplicate incidents into the existing operations event center. — *Implemented 2026-12-28 as the zero-LLM `ops.fleet-patrol` workflow plus `runFleetPreflight` fleet-signature cursor dedupe over `_memory.cursors`; live-verified 2026-12-28 against the real fleet (first run woke on the offline `allen-laptop` anomaly, second identical run stayed silent).*
- [x] **P44.3 Approval-Gated Remediation & Lifecycle Management:** read-only diagnostics by default; consequential actions (`node restart`, service drain/cordon, Hub cache pre-warm, version sync/upgrade dry-run → plan confirmation → execution, stale sandbox/worktree hygiene with `dry-run` first) always pass policy checks and human approval at consequential boundaries. — *Implemented 2026-12-28 via `ops-autonomy.yaml` (`loadOpsAutonomyConfig`, fail-closed on invalid config) with `auto` whitelist defaults limited to `hygiene_temp_cleanup` + `retention_quarantine_apply`, per-action circuit breakers, idempotent ops autonomy ledger, `dry_run`-first previews, Hub-side re-evaluation of forwarded actions, and hard `require_approval` floors for `release_rollout`, `set_role_concurrency_limit` and `hub_service_restart`; ops schedules remain default disabled until the operator enables them.*
- [x] **P44.4 Automated Ops Workflows on P15:** build reusable workflows for (a) periodic node probe + online/offline & version-drift digest, (b) Hub release cache warm-up and staged canary → fleet rollout supervision, (c) scheduled system file/config/worktree hygiene audit with quarantine-safe cleanup and post-check report, and (d) incident triage → remediation plan → approval → execution → verification. — *Implemented 2026-12-28 as five published builtin workflow definitions (`ops.fleet-patrol`, `ops.hub-guardian`, `ops.node-remediate`, `ops.release-rollout-supervisor`, `ops.system-hygiene` in `dispatcher/config/ops-workflows-definitions.ts`) with `condition`-based routing (no `subworkflow` pause traps, no converging quality gates), `approverPolicy` on all approval stages, 0-LLM W3 node remediation, pure `suggest_action` (no Hub reads), and idempotent `enabled: false` schedule bootstrap from web/serve startup only; real engine runs verified in Task 13; final whole-branch review hardening (stale `executing` ledger reaper, execution caps clamp, idempotency identity check, approval→target binding on stage + envelope paths, snapshot `view` marker) landed in the pre-merge fix wave.*
- [ ] **P44.5 Federation Loop Hardening (independent hardening):** propagate incoming `X-KestrelDock-Via` (append local node ID rather than overwrite) and increment `X-KestrelDock-Hop` from inbound hop on `callRemoteMcpTool` so multi-hop forwarding cycles cannot bypass the HTTP 508 guard via header re-stamping.

---

## 11aa. P45 — Workflow Session Ownership & General↔Domain Specialist In-Thread Collaboration

**Status:** `Complete` (2026-12-28; merged into `main`, pushed to GitHub, released in **`v0.14.0`** (`4d13685`) and deployed fleet-wide via Hub managed rollout). Spec/design details recorded in `docs/dev/agent-runtime-and-registry.md` §2.5 and `docs/user/dashboard-guide*.md` §3.1. Standard usage pattern confirmed by operator: users converse with `general-assistant`; domain specialist assistants handle domain work in the same conversation and reply in their own assistant bubble — no new session created, and future domain specialists must follow this pattern.

- [x] **P45.1 Workflow Session Attribution & Cascade Deletion (`9042ac3`):**
  - `workflow_runs` schema adds `session_id` / `chat_thread_id` with post-migration index creation; `resolveSessionForNewRun` reuses the chat's `cht_` bound session for `chatThreadId` runs (rejecting deleted/unknown threads via `unknown_chat_thread`) and pre-creates a `wfs_<sha256(runId)>` dedicated session for standalone runs (workflow console, CLI, schedules) without polluting the left chat rail.
  - Stage `worker_tool` / `agent` `dispatchTask` calls and nested `subworkflow` runs inherit `sessionId` / `chatThreadId`; local `invoke_workflow` and `invoke_workflow_request` propagate `chatThreadId`.
  - `SessionDeletionService` + `SessionRepository` add `active_workflow` blockers (`session_has_blockers`) before any file quarantine, cascade-delete `workflow_runs` + `workflow_run_events` in `mode=all`, detach session/workflow links in `mode=cleanup` (files quarantined), and `chat_only` / `cancel-tasks` cancel non-terminal workflows.
  - `web/src/lib/chat-workflow-scope.ts` scopes chat-stage workflow cards to `activeThreadId` (empty chat never renders global workflow runs).
- [x] **P45.2 In-Conversation Workflow Launch, Live Cards/Drawer & Ops UX Hardening (`fcf7fc9`):**
  - New `POST /api/agent-chat/workflow-runs` (`AgentTeamService.startChatWorkflow`, tenant-scoped auth allowlist) creates/reuses a chat thread, writes launch + assistant bubble with `linkedWorkflows` (and failure message + `chatThreadId` on bad inputs), and binds the run to the same `cht_` session. Composer Workflow tab allows blank inputs (defaults) or JSON with strict error reporting and workflow-specific placeholder; JSON launches default thread title to `工作流：<工作流名>`.
  - `InspectorDrawer` polls `getWorkflowRun` every 2s and reloads artifacts on status change; `InlineWorkflowLinkedCard` self-polls every 2.5s until terminal and resets transient decision labels when the approval stage moves on; live tool/reasoning progress indicator polls thread task events every 2.5s with optimistic new-thread sidebar insert and immediate thread switching.
  - Fixed `resolveNodeDeploymentInfo` so `not-configured` placeholder deployment profiles defer `managed` to probe `deployment_runtime.managed` (verified live on Hub after `v0.14.0` upgrade: `mac-m5 managed=false`, 4 VPS `true`) and passed `chatThreadId: threadId` in the `invoke_workflow_request` fallback `auditContext`.
- [x] **P45.3 Same-Thread General→Ops Specialist Collaboration (`3c73f82`):**
  - Added `ops-consult.ts` (`runOpsAssistantConsult`, `OPS_CONSULT_EVENT = ops_assistant_consulted`) and `consult_ops_assistant` tool mounted exclusively on `general-assistant` (hardcoded `ops-assistant` target, max 3 calls per run, bounded child-wait 240s, abort/timeout/invalid-question guards) with specialist-collaboration system prompt instructions.
  - Child `ops-assistant` task runs `ops/operator` role with read-only `ops_*` tools, `ops_assistant` memory and 5 allowlisted `ops.*` workflows inside the same `cht_` session, carrying recent thread context snippet (`buildOpsConsultChildPrompt`) for follow-up continuity. Completed parent turn appends a short fixed general handoff bubble plus an independent `ops-assistant` bubble with its full answer, `linkedWorkflows` cards and `ops_assistant` memory consolidation; general assistant never mounts `ops_*` tools and its verbose echo is suppressed.
  - Fixed `mapThreadRow` (`BUG-050`) to pin thread `targetId`/`targetKind` to the **first user message** so replies from a domain specialist bubble never redirect subsequent `general-assistant` follow-ups into a new thread. Added actor-aware live progress labels (`运维管家正在推理分析 / 正在调用工具…`).
- [x] **P45.4 Verification, Release & Hub-Managed Fleet Rollout:**
  - Full gates on `3c73f82`: `npm test` **1456 pass / 0 fail**, `npm run test:security` **1199 pass / 0 fail** (196 files in `SECURITY_TEST_FILES`), typecheck and build exit 0; CU real Chrome two-turn same-thread handoff + `ops.node-remediate` `diagnose_only` inline workflow card + cascade delete verified end-to-end with zero leftover tasks/runs.
  - Released `v0.14.0` (`4d13685`) on GitHub Actions with all 4 assets; Hub `POST /api/system/upgrade` (`scope: 'all'`, 4 online managed VPS) populated Hub release cache `v0.14.0`, upgraded `gcp-us`, `nanjing-vps`, `shanghai-vps` (via Hub cache intranet signed URLs), `tokyo-vps` all to `0.14.0` (`previous=v0.13.0`, `promoted`, `managed=true`), then self-upgraded Hub to `v0.14.0` and restarted user services cleanly; final dry-run `already_up_to_date` on all 4. `mac-m5` non-managed development node updated via local checkout build (`0.14.0`); `allen-laptop` remained offline (skipped safely).
  - Cleaned stale dev environments on `mac-m5` and `kdk-hub` (4 obsolete git worktrees, 10 merged local branches on Mac + 1 on Hub, 242 stale `/tmp` KDK dev logs/patches/test artifacts on Mac, 77 MB orphan release copy `.worktrees/release-v0.9.6`, 10-day-old orphaned `/tmp/kdk-hub-patch-receiver.py` process holding port 18377, empty sandbox/test dirs, and 5 `/tmp/kestreldock-*` test dirs on Hub; the uncommitted `/tmp/kdk-f` patch was backed up to `~/.kestreldock/backups/kdk-f-worktree-uncommitted-20261228.patch` before worktree removal).

---

## 12. Dependency and delivery order

The recommended sequence is intentionally conservative and now includes the multi-edition contract and release stages:

1. **Repository and node baseline hygiene — complete.** `origin/main` is the canonical sync point between `kdk-hub` and `mac-m5` (`mac-m5` remains excluded from automated production rollout); `allen-winpad` and `allen-laptop` serve as Windows 11 validation nodes.
2. **P13.1 sandbox standardization — complete (2026-12-21).** Verified across macOS (`macos_seatbelt`), Windows 11 (`windows_restricted` under P23), and Linux (`linux_bwrap` under unprivileged `ubuntu` via narrowly scoped `/etc/apparmor.d/bwrap` + `LinuxInferenceBroker` over Unix domain socket inside `--unshare-net`), plus fail-closed `docker` and published cross-platform capability matrix (`docs/ARCHITECTURE.md` Section 3.1).
3. **P13.2–P13.6 observability & guarded ops — complete.** Log lifecycle (P13.2), end-to-end tracing (P13.3), unified metrics (P13.4), operations event/incident center (P13.5), and guarded operations automation (P13.6) are all implemented and verified.
4. **P13.7 Node Capability Schema — complete.** Preserve its versioned evidence model as the common capability contract for Agent routing, Workflow placement, dispatch and fleet scheduling.
5. **P13.8 Generic Node Deployment Platform — complete (platform, Windows adapter & security gates).** P13.8.1–P13.8.8 plus `WindowsScheduledTaskDeploymentAdapter` (`windows_scheduled_task`) completed and verified (live multi-VPS Prototype G rollout remains an explicit operator-authorized action per Rule 8).
6. **P13.9 Multi-Edition Core Contracts and Artifact Delivery — complete.** P13.9.1–P13.9.6 and all acceptance/security regression gates passed on 2026-12-20.
7. **P14 Agent Execution Fabric — complete.** P14.1–P14.6 runtime wiring, security gates, and bilingual Agent Operations UI completed and verified on 2026-12-20.
8. **P15 Workflow Platform Core — complete.** P15.1–P15.6 runtime, REST/MCP/CLI, and harness completed, isolated from host DB state (in P19 Track A), and verified across `kdk-hub` and `mac-m5`.
9. **Personal & Small-Team Ergonomics & Simplification (P0–P2) — complete.** `trust_mode: personal | team`, configurable Shell policy, MCP tool-group filtering + compact external responses, direct `set_role_concurrency`, lightweight `tool_runner` fast-path, in-place `upsert_agent`, and runtime `modules.*` toggles verified.
10. **System Optimization, Stability & Hub Control Plane (P19 Track A + P17.1/P17.4/P17.5/P17.6) — complete (2026-12-20).** Delivered test isolation, sandbox hygiene, process memory telemetry, SHA-256 SQLite+YAML backup/verify/restore, federation circuit breaker & soak/SIGKILL crash-recovery tests, Hub Node Switcher, `kdk fleet`, and `mixed-edition-matrix` CI. Static three-package builds (`P17.2`–`P17.3`, `P17.7`) remain deferred.
11. **P18 Web Dashboard Control Plane v2 (Phase 0–3) — complete (2026-12-20).** Delivered modular `dispatcher/web/ui/`, Agent Studio, Workflow Studio (SVG DAG, templates, approvals), Node Control Plane, and Session Hub.
12. **P20 Per-Role Multi-Worker Execution & Network-Scoped Routing — complete (2026-12-20).** Delivered `allowed_workers`/`default_worker`, tighten-only `network_scope`, fleet placement, and bulk-binding CLI/UI.
13. **P21 Portable Workflow Bundles (`WorkflowBundle`, `runtimeDependencies` Preflight & Cross-User Sharing) — complete (2026-12-20).** Delivered `.kdkwf` sanitized export/import, P13.7 `dependencyDiff` preflight, and Dashboard 3-step quarantine wizard.
14. **P22 Resilient Multi-Key Model Pools, Active/Passive Probing, Fallback Chains & Loopback Proxy — complete (2026-12-21).** Delivered multi-key pools, model enable/disable governance, hybrid probing (`supports_tools`), ordered fallback chains, and `127.0.0.1` loopback proxy routing for `pi_worker`.
15. **P23 Windows Platform Parity, Native Sandboxing (`windows_restricted`), Runtime Fixes & Live `allen-winpad` Validation — complete (2026-12-21).** Delivered Windows `shell_exec` quoting/UTF-8, `PATHEXT`/WindowsApps stub/CJK/Git-for-Windows probes, non-blocking CPU utilization, drive-case & NTFS Junction path hardening, Win32 Job Object `windows_restricted` sandbox, `scripts/windows/install-service.ps1`, and published cross-platform capability matrix.
16. **P24 Adaptive Role-Readiness Workflow Placement & Federated Workflow Tool Collaboration — complete (2026-12-22).** Delivered bound-backend active health summary (`backend.summary.active_health` / `ready_count`), direct `node.roleId` & automatic role-readiness / `custom_tool_run` placement compilation, read-only `custom_tool_get`, Fleet Readiness Matrix, Hub → node SHA-256 incremental `sync-tools`, and node → Hub `pull-tool` stage-scoped workflow version promotion across CLI, MCP, REST, and Workflow Studio UI.
17. **P25 Worker Credential Governance, Layered Readiness Probing & Unified ACP Execution — complete (2026-12-22).** Delivered `builtin_adapters.pi_worker` 3-state telemetry, external CLI L1/L2/ACP `auth_check` probing with TTL cache & secret redaction, passive runtime circuit breaking (`auth_failed` / `quota_exceeded`) preserving Dispatcher `fallback_on_error` + `idempotent` guards, optional `use_node_backend_proxy` with sandbox `allowLoopbackPort`, unified `protocol: 'cli' | 'acp'` stdio JSON-RPC execution (`plan`/`auto` mode mapping, `session/update` streaming, `session/cancel`), Fleet Readiness `workerIssues` + Dashboard L1/L2/L3 UI, and 93-file security regression gate.
18. **P26 Unified Fleet Release & Safe Node Auto-Upgrade — Phase 1 complete; Phase 1.5 implemented with native Windows validation pending.** P26.8 bootstrap installers, managed layout, watchdog, tests and documentation are delivered; only native Windows PowerShell 5.1/7 parse and dry-run smoke evidence remains before closing P26.8 and considering live P26.7 background polling.
19. **P27 Worker-Aware Task Allocation, Capability-First Placement & Explicit Tool-Runner Degradation — complete.** P27.1–P27.7 are implemented and verified through 104 security-listed files, full default tests, authorized `mac-m5` direct/model-bound tasks, and operator-accepted isolated loopback model-less peer, failure-policy, and Workflow acceptance.
20. **P28 Role-First Progressive Disclosure, Ephemeral DAG Hook Convergence & Configurable Degradation — complete (2026-12-23).** P28.1–P28.5 implemented and verified across 106 security-listed files, `module-boundaries.test.js`, `npm run test:runner` (14/14), typecheck, and build.
21. **Next Active Candidates:**
    - **P44 Dedicated Fleet Ops Agent & Automated Operations Workflows** — merged into `main` and shipped in `v0.14.0` (`§11z`); only P44.5 `X-KestrelDock-Via`/`Hop` multi-hop header propagation hardening remains as the follow-up.
    - **P45 Workflow Session Ownership & General↔Domain Specialist In-Thread Collaboration** — shipped in `v0.14.0` (`§11aa`); establishes the standard pattern for future domain specialist assistants.
    - **P16 Full Fleet Benchmark Acceptance** — execute and record the complete multi-node `topic-to-narrated-video` v4 run with all three human approval checkpoints.
    - **P26 Phase 1.5 Native Windows Closeout** — run the implemented PowerShell 5.1/7 parse and dry-run smoke checks when a Windows host is available.
    - **Targeted Operational Follow-ups** — Ed25519 `.kdkwf` bundle signing (P21 follow-up); the separate `video.product_promo@1.0.0` template remains deferred by operator direction.
22. **Deferred / Opt-in:**
    - **P26 Phase 2 (`P26.7` Auto-Rollout Scheduler)** — `upgrade_policy` schema and disabled-by-default `FleetAutoRolloutScheduler` landed at `5799de8`; live background release polling and approval-gated auto-execution remain deferred/opt-in.
    - **P17.2–P17.3 & P17.7** — Static three-package build splitting (`dist/lite`, `dist/standard`, `dist/pro`) and edition-specific release docs/artifacts.
    - **P19 Track B (`trust_mode: team` Governance)** — Heavy multi-tenant quotas, org SLOs, extension SDK, and enterprise DR.

P13.8 and P13.9 are both mandatory prerequisites for P14. P13.9 must not be interpreted as a requirement to finish the final multi-edition build, MCP tool reduction or Node Switcher before P14.

A blocker in Windows or privileged Linux sandbox testing must remain visible. Where safe, independent read-only design and tests may proceed, but do not mark the blocked security item complete or enable a less-restricted execution profile as a workaround.

---

## 13. Architecture decisions to preserve

1. **Cloud Supervisor + KDK execution autonomy.** Cloud owns the business objective; KDK makes bounded execution decisions.
2. **Workflow controls process; Agent handles uncertainty.** Do not replace predictable steps with unnecessary model calls.
3. **Reuse existing P11 primitives.** Registry, capability profiles, routing, versioning, quality metrics and DAG execution are the foundation.
4. **Prefer typed contracts over prompt-only conventions.** Task, Workflow, node, artifact and quality result schemas are versioned.
5. **Pin versions for reproducibility.** Workflow, Agent, prompt/skill, Worker/tool and model configuration must be captured in each run snapshot.
6. **Make autonomy bounded.** Limits apply to turns, tools, child Agents, delegation depth, time, tokens, retries, concurrency and data scope.
7. **Treat artifacts as first-class outputs.** Large files move by reference; lineage and checksums are recorded.
8. **Use deterministic checks wherever possible.** File format, duration, codec, schema, test results and integrity should not depend solely on an LLM judgement.
9. **Keep human approval at consequential boundaries.** Agent autonomy must not implicitly grant deploy/admin or destructive permissions.
10. **No unsupported guarantees.** Generative outputs can vary; promise stable contracts and quality controls, not identical bytes.
11. **Node diversity is explicit.** A general Workflow uses capability-based fleet placement; a node-restricted Workflow declares its allowed node scope; a distributed Workflow can assign stages to different compatible nodes. Never hide these differences in a prompt or hard-code a hostname when a capability/pool requirement is sufficient.
12. **Hard requirements and preferences are different.** Unknown hard capability evidence blocks placement; soft preferences rank eligible candidates but never override security, scope or hard constraints.

---

13. **One codebase, one federation protocol, multiple editions.** Lite, Standard and Pro are build/runtime product profiles over shared contracts, not separate repositories or incompatible networks.
14. **Edition, capability and authorization are orthogonal.** Edition determines shipped features, capability evidence determines technical compatibility, and explicit policy determines permission/deployability; none may grant another.
15. **Separate Role policy from optional inference.** Role permissions, sandbox and tool constraints remain common; model/backend bindings and multi-turn inference are optional edition capabilities.
16. **Hub is the normal control plane; Workers stay minimal.** Prefer authenticated star-oriented federation and keep local diagnostics available without exposing every Worker Dashboard or proxy.
17. **MCP groups classify exposure, not authority.** core, workflow and ops decide which tools are mounted in an edition/profile; every invocation still requires independent authorization, tenant checks, audit and sandbox enforcement.
18. **Artifacts move by reference with integrity and tenant isolation.** Prefer registered artifact references and authenticated streaming over copying large payloads into model context; verify ownership, checksums, expiry and lineage.
19. **Personal-first ergonomics with opt-in team governance.** Default to `trust_mode: personal` (master operator access, relaxed everyday ops Shell policy with destructive-command denylist preserved, compact external MCP responses, lightweight `tool_runner` fast-path, direct `set_role_concurrency` and `upsert_agent`, runtime `modules.*` toggles) while preserving full `trust_mode: team` multi-tenant isolation and peer-to-peer `audit_context` propagation (`verbose: true` on internal federation RPCs).
20. **Role owns the worker allowlist and network ceiling; task/Agent selection can only tighten.** A Role may authorize multiple local and network-enabled Workers via `allowed_workers` (or group inheritance) when `data_policy: cloud_allowed`, while `local_only` Roles reject any `allow_egress` Worker. Agent preferences, task-level `constraints.worker` / `constraints.network_scope`, and runtime fallback must remain strictly inside the Role's allowlist and never widen network egress.
21. **Workflow dependencies are declared and installed out-of-band; shared bundles are sanitized on export and quarantined on import.** Never run package managers inside runtime workflow stages. Bundle custom tools, lockfiles, and OS recipes in `.kdkwf` archives with SHA-256 verification, scan exports with `secret-hygiene`, strip host pins for cross-user sharing, and require explicit code/egress/preflight review in Web Dashboard or CLI before installing tools or creating a `draft` version.
22. **Model routing is two-tier, policy-bounded, and sandbox-isolated.** Key rotation and model fallback chains operate strictly inside the Role's effective `data_policy` and task `network_scope` (a `local_only` task never fails over to a cloud backend). Active probing runs only on explicitly enabled models with recent-success skip guards to protect free API quotas. Sandboxed CLI workers (`pi_worker`) talk to an ephemeral, run-authenticated `127.0.0.1` loopback router proxy so real cloud API keys never touch disk and `no_net` OS sandboxes remain intact.
23. **Windows sandbox boundaries are honest, layered, and fail-closed.** On Windows hosts without Docker, `windows_restricted` enforces canonical path/junction confinement, per-run temp isolation, credential sanitization, and Windows Job Object process-tree containment while explicitly reporting host-network status (`windows_job_restricted_host_net:<profile>`); requesting `docker` without a live daemon fails closed without silent downgrade.
24. **Workflow placement is capability/readiness-driven and federated tool evolution is Hub-anchored and explicit.** Stages route by resolved Role/Worker readiness, applying bound-backend health only to Workers that declare an inference dependency rather than treating it as a node-wide availability switch; custom tools synchronize incrementally from Hub to nodes (`sync-tools`) and promote from nodes back to Hub (`pull-tool`) via SHA-256 diffs, secret-hygiene gates, dry-run previews, and explicit operator authorization.
25. **Worker credential ownership and layered readiness are explicit, secret-redacted, and idempotency-safe.** Built-in `pi_worker` keys remain strictly node-owned through per-run loopback proxies (`ready` vs `degraded_fallback` vs `unavailable`); external CLIs use zero-token L1/L2/ACP pre-checks with TTL caching and passive runtime circuit breaking (`auth_failed`/`quota_exceeded`) that fails fast without bypassing `fallback_on_error` / `idempotent` role guards; `protocol: 'acp'` executes over structured stdio JSON-RPC (`plan` for read-only roles, `auto` for write roles) with `session/cancel` on abort and mandatory `redactSensitiveText` across `auth_hint`, circuit reasons, and federation telemetry.
26. **Task allocation selects eligible execution pairs, and degradation has explicit fulfillment semantics.** Backend health constrains only model-dependent Workers. Direct deterministic work uses `tool_worker`; reasoning work selects an authorized healthy built-in, CLI, or model-bound Worker through requirement-driven `(node, worker)` planning. When no reasoning Worker remains, automatic `tool_runner` degradation is permitted only inside the original policy/workspace boundary and must report `complete`, `partial`, or `context_only` fulfillment independently of process execution success.
27. **Role-first ergonomics and ephemeral DAG convergence preserve strict Core/Pro and permission boundaries.** Daily workflows and Dashboard primary views lead with Roles and `(node, worker)` placement while preserving `list_agents` backward compatibility via opt-in `explicit_only` filtering; ephemeral P11.4 DAGs converge onto P15 exclusively through `dispatcher/core/workflow-platform-hook.ts` (never importing Pro modules from Core); declarative Role `fallback_plan` entries remain bounded by Role sandbox/policy ceilings; and Fleet Readiness remediation integrates with P13.6 Advisory Proposals with one-click automation strictly limited to SHA-256-verified P24 `sync_workflow_tools`.
28. **Node health is explicitly layered into `Node Ready`, `Tool Ready`, and `Worker Ready`.** Control-plane liveness/protocol compatibility (`Node Ready`), verified sandboxed local tool execution (`Tool Ready`), and verified model/CLI inference with result validation (`Worker Ready`) are tracked independently in `readiness_layers`. Passive successful real traffic refreshes verification cheaply to protect API quotas, while broken sandboxes or empty/mismatched inference replies fail closed instead of producing false-positive routing.
29. **Resident agents run on a bounded Sleep–Wake model, and multi-agent collaboration stays strictly tighten-only.** Always-on agents never run infinite LLM loops; Hub-owned durable schedules/events wake bounded runs only after optional zero-token deterministic preflight checks, budget caps, and circuit-breaker checks, persisting incremental watermarks/memory across runs and routing external side effects through `approvalContext`. Agent differentiation profiles, `compete` tournaments, Shared Blackboards, and runtime `delegate_subtask` calls must remain strictly bounded in depth/budget/size and may never widen Role permissions or `data_policy`.

## 14. Progress tracking

Update the checkbox and status after each accepted work item. Suggested status vocabulary:

- `Not started`
- `In progress`
- `Blocked`
- `Deferred`
- `Complete`

| Workstream | Current status |
|---|---|
| P10.1 / P13.1 sandbox standardization | `Complete` (2026-12-21; macOS Seatbelt, Windows `windows_restricted`, Linux unprivileged `bwrap` + `LinuxInferenceBroker`, fail-closed `docker`, and published capability matrix all verified) |
| P23 Windows Platform Parity & Native Sandboxing | `Complete` (2026-12-21; `P23.1`–`P23.6` implemented, security-gated, and live-verified on `allen-winpad` Windows 11 `10.0.26300`) |
| P24 Adaptive Role-Readiness Workflow Placement & Federated Tool Collaboration | `Complete` (2026-12-22; `P24.1`–`P24.5` implemented, security-gated across 91 `--security` suites, and verified on `kdk-hub`) |
| P25 Worker Credential Governance, Layered Readiness Probing & Unified ACP Execution | `Complete` (2026-12-22; `P25.1`–`P25.6` implemented, audited, security-gated across 93 `--security` suites, and verified on `kdk-hub`) |
| P26 Unified Fleet Release & Safe Node Auto-Upgrade | Phase 1 `Complete` (`P26.1`–`P26.6` + `5799de8` rollback/commit hardening); Phase 1.5 `P26.8` `In progress` (`P26.8.1`/`P26.8.2`/`P26.8.4` complete & `P26.8.3`/`P26.8.5` implemented & verified on `kdk-hub` across `108` `--security` suites and full `npm test` `885/891` pass; awaiting native Windows `.ps1` parse/smoke check); Phase 2 `P26.7` `Deferred` (policy/scheduler foundations in `5799de8`) |
| P27 Worker-Aware Task Allocation, Capability-First Placement & Explicit Tool-Runner Degradation | `Complete` (2026-12-23; P27.1–P27.7 implemented, deterministic security gates verified across 104 files, and authorized `mac-m5` plus operator-accepted isolated loopback model-less peer acceptance passed) |
| P28 Role-First Progressive Disclosure, Ephemeral DAG Hook Convergence & Configurable Degradation | `Complete` (2026-12-23; P28.1–P28.5 implemented, verified across 106 `--security` suites, `module-boundaries`, `test:runner` 14/14, typecheck, and build on `kdk-hub`) |
| P29 Three-Tier Layered Node Readiness (`Node Ready` / `Tool Ready` / `Worker Ready`) | `Complete` (2026-12-24; `P29.1`–`P29.4` implemented, verified across 109 `--security` suites (`685/690` pass, 5 expected platform skips), full `npm test`, `test:runner` 14/14, `deploy:test` 68/68, typecheck, and build on `kdk-hub`) |
| P30 Explicit Worker Inference Modes & Verified CLI Execution | `Complete` (2026-12-24; explicit KDK/local/self-managed modes, legacy compatibility, model-constrained placement and `allow_partial` degradation, 111-file security gate, full tests, and isolated real-Chrome Dashboard acceptance) |
| P31 Hub Verified Release Cache & Private-Network Fleet Upgrades | `Complete` (2026-12-25; signed grants, private-network Hub cache, JIT per-node rollout verified across fleet) |
| P32 Standardized Reusable Role Skill System (`SKILL.md` v1) | `Complete` (2026-12-26; `P32.1`–`P32.5` verified across 117 `--security` suites) |
| P33 Tighten-Only MCP Scoping & Runtime MCP Call Guards | `Complete` (2026-12-26; `P33.1`–`P33.3` verified across 118 `--security` suites; `P33.4` Dashboard MCP subset picker delivered in P39.2/P39.3) |
| P34 Workflow Execution Hardening & Benchmark Reference Workflow | `Complete` (2026-12-26; v4.2.1 benchmark workflow live-verified 15/15 + full code review hardening) |
| P35 Resident & Scheduled Agents (Sleep–Wake Engine & Persistent Memory) | `Complete` (2026-12-26; SQLite schedules/runs/memory, 5-field cron parser, zero-token preflight, daily caps, circuit breaker, REST/5 MCP tools/CLI/Dashboard verified across 122 `--security` suites) |
| P36 Agent Differentiation Profiles, Multi-Agent `compete` & Maker–Checker Loops | `Complete` (2026-12-26; tighten-only cognitive profiles, `compete` Best-of-N/Judge/Synthesizer node, Maker–Checker rework feedback injection, quality-weighted routing bonuses verified across 122 `--security` suites) |
| P37 Shared Blackboard Collaboration & Dynamic Supervisor Delegation | `Complete` (2026-12-26; 64 KiB CAS Shared Blackboard, namespace write allowlists, runtime `blackboard_read`/`blackboard_patch` & P14.3-gated `delegate_subtask` tools, `/blackboard` & `/collaboration` REST + Dashboard UI verified across 122 `--security` suites) |
| P38 Dashboard Agent Command Center, Workgroups (Teams) & Multi-Team Arena | `Complete` (2026-12-26; full P33/P36 Agent Studio, SQLite Teams/Arena/Chat threads, 4 coordination modes, side-by-side Multi-Team Arena + Judge + human winner pick, conversational Agent/Team console verified across 124 `--security` suites) |
| P39 Full-Stack Agent Customization (Soul, Skills, Granular MCP Subset & Persistent Memory Loop) | `Complete` (2026-12-26; Agent-scoped shared Skills, P33.4 granular MCP subset picker, Soul base preview, inline Persistent Memory Manager, chat/team auto-consolidation & cross-node federated propagation verified across 125 `--security` suites and real Chromium E2E on `mac-m5`) |
| P40 Bidirectional Agent ↔ Workflow Synergy (Cross-Node Blackboard Sync, Workflow→Agent Memory, `invoke_workflow` Tool & Workflow `team` Stage) | `Complete` (2026-12-26; `P40.1`–`P40.5` implemented, verified across 127 `--security` suites and live multi-node + real Chromium E2E across `kdk-hub`, `gcp-us`, and `mac-m5`) |
| P41 Conversation-First Web Dashboard v3 (Vite + Preact + TS Static Control Plane) | `Complete` (2026-12-27; `P41.1`–`P41.5` + Full v2 Parity Phases 1–4B complete — sole dashboard at `/` in `dist/web/`, 6 workspaces, paginated lists default 10, workflow & project tab selectors, Settings 3 tabs, legacy v2 `dispatcher/web/ui*` deleted, `/legacy` 302 → `/`, missing Vite dist → 503, clean `--security` gate green) |
| P42 Dynamic Runtime Subagents & Context Governance | `Complete` (merged into `main`, pushed to GitHub and included in `v0.14.0` release) |
| P43 Chat Thread ↔ Execution Session Linkage | `Complete` (shipped in `main` and `v0.14.0`; three-mode deletion confirm-only UX, title input removed) |
| P44 Dedicated Fleet Ops Agent & Automated Operations Workflows | `Implemented (P44.1–P44.4) / P44.5 open` — merged into `main`, released in `v0.14.0` (`4d13685`) and upgraded on Hub + 4 VPS via Hub release cache; P44.5 multi-hop header hardening remains open |
| P45 Workflow Session Ownership & General↔Domain Specialist In-Thread Collaboration | `Complete` (2026-12-28; `9042ac3`, `fcf7fc9`, `3c73f82` in `main` and `v0.14.0`; `npm test` 1456 pass / 0 fail, `test:security` 1199 pass / 0 fail, 196-file security allowlist; CU two-turn same-thread ops handoff + workflow card + cascade delete verified; fleet upgraded via Hub) |
| P12.2 / P13.2 log lifecycle | Complete (2026-12-18) |
| P12.3 / P13.3 end-to-end tracing | Complete (verified in Section 5 P13.3.1–P13.3.8; trace propagation, cursor retrieval, restart-safe timeline, federated aggregation) |
| P12.4 / P13.4 unified metrics | Complete (verified in Section 5 P13.4.1–P13.4.8; versioned metric contracts, SQLite retention, Web/MCP/federated queries) |
| P12.5 / P13.5 operations event center | Complete (verified in Section 5 P13.5.1–P13.5.8; durable event journal, incident dedup/lifecycle, bilingual operator UI) |
| P12.6 / P13.6 guarded operations automation | Complete (verified in Section 5 P13.6.1–P13.6.5; diagnostics, advisory proposals, policy/approval gates, runbooks & rollback) |
| P13.7 Node Capability Schema and evidence model | Complete (2026-12-19) |
| P13.8 Generic Node Deployment Platform | Complete (2026-12-20; platform & security gates verified; live remote VPS rollout requires explicit operator authorization per Rule 8) |
| P13.9 Multi-Edition Core Contracts and Artifact Delivery | Complete (2026-12-20; P13.9.1–P13.9.6 and security regression gate verified) |
| P14 Agent Execution Fabric | Complete (2026-12-20; P14.1–P14.6 runtime wired, security-gated, and verified across Core/Pro boundary, TaskContract, budgets/checkpoints/replay, constrained planning/delegation, tenant-isolated context/memory, deterministic verification/recovery, and bilingual Agent Operations & Observability UI) |
| P15 Workflow Platform Core | Complete (2026-12-20; committed & pushed at `c5451e9` / `4b58508`; P15.1–P15.6 runtime, REST/MCP/CLI, harness verified; test DB isolation completed in P19 Track A) |
| Personal & Small-Team Simplification (P0–P2) | Complete (2026-12-20; `c5451e9` / `4b58508`; `trust_mode: personal`, configurable Shell policy, MCP tool-group filtering + compact external responses, `set_role_concurrency`, lightweight `tool_runner`, in-place `upsert_agent` with `.bak` rollback, runtime `modules.*` toggles; verified on `kdk-hub` & `mac-m5`) |
| P19 Track A — System Optimization & Stability | Complete (2026-12-20; Sprints 1–3: P15 test DB isolation, automated sandbox temp-dir hygiene & process memory metrics, SHA-256 `VACUUM INTO` backup/verify/restore, per-node federation circuit breaker + soak/SIGKILL crash-recovery harness, `kdk fleet status\|verify\|sync`) |
| P17 Hub Control Plane & Fleet Ops | Complete for active scope (2026-12-20; P17.1 & P17.4 via runtime `modules.*` & MCP filtering; P17.5 Hub Node Switcher & star-topology `/api/fleet/context` + `/api/fleet/verify`; P17.6 `mixed-edition-matrix` CI; P17.2–P17.3 static 3-package builds deferred) |
| P18 Web Dashboard Control Plane v2 (Nodes, Sessions, Agent Studio & Workflow Studio) | Complete (2026-12-20; Phase 0–3 modular UI, Agent/Workflow Studio + SVG DAG, Node circuit-reset/sync-plan/matcher, SQLite Session Hub + tenant ACL) |
| P20 Per-Role Multi-Worker Execution & Network-Scoped Routing | `Complete` (2026-12-20; P20.1–P20.5 verified, 78/78 security regression files green) |
| P21 Portable Workflow Bundles, `runtimeDependencies` Preflight & Web Dashboard Sharing | `Complete` (2026-12-20; P21.1–P21.5 verified on `kdk-hub`, 80/80 security regression files green) |
| P22 Resilient Multi-Key Model Pools, Active/Passive Probing, Fallback Chains & Loopback Proxy | `Complete` (2026-12-21; P22.1–P22.6 implemented, security-gated, and verified) |
| P16 Benchmark Reference Workflow & Video Product Promotion Follow-on | `Benchmark implemented / Fleet acceptance pending` (`topic-to-narrated-video` v2–v4 delivered; full multi-node three-human-gate run remains open); separate `video.product_promo@1.0.0` template `Deferred` by operator direction |
| P19 Track B — Multi-Tenant Governance & Scale | `Deferred` / Opt-in (`trust_mode: team` / Enterprise only) |

### Remaining Undeveloped / Open Work Inventory (Audited 2026-12-28 — operator decisions applied)

> Operator scope decisions retained: **P13.8** closed as already verified; **P16** on hold (not to be done for now); **P26.8** waits until a Windows host is online; Dashboard login UX redesign is **not in scope** for now; `pi_worker` is **not required by default** (users opt in via `kdk` later); `mac-m5` stays non-managed for development.

| Category | Item | Scope & Codebase Status | Priority / Gate |
|---|---|---|---|
| **Waiting on Windows Host** | **P26 Phase 1.5 (`P26.8` Bootstrap & Managed Layout Convergence)** | Implemented and verified on Linux/macOS and `kdk-hub`; remaining native Windows PowerShell 5.1/7 `.ps1` parse & `-DryRun` smoke check is deferred until a Windows host is online (note: `allen-laptop` is currently offline). | Waiting on Windows host availability |
| **Ops Follow-up (core shipped)** | **P44.5 Federation Loop Header Hardening** | P44.1–P44.4 (`ops-assistant`, Hub-authoritative `ops-hub.yaml` snapshot, autonomy policy/circuits/ledger, 5 `ops.*` workflows, `/api/ops/*`, Ops Automation panel, `kdk ops` CLI) shipped in `v0.14.0`. Only P44.5 remains: propagate incoming `X-KestrelDock-Via` (append local node ID rather than overwrite) and increment `X-KestrelDock-Hop` from inbound hop on `callRemoteMcpTool` so multi-hop cycles cannot bypass HTTP 508 via header re-stamping. Ops schedules remain `enabled: false` by default until enabled by the operator. | Open follow-up (P44.5 only) |
| **Ops Usage Follow-up (optional)** | **`mac-m5` placeholder profile cleanup on Hub (optional)** | Fixed in code (`v0.14.0` `resolveNodeDeploymentInfo` treats `not-configured` profiles as hints and reports `managed=false` from probe telemetry, verified live on Hub). Optionally remove the legacy `mac-m5` placeholder block from Hub `deployment-profiles.yaml` for tidiness; it is harmless while `purpose=development` and `deploy_enabled=false`. | Optional cosmetic cleanup |
| **Deferred Acceptance** | **P16 `topic-to-narrated-video` full fleet run** | v2–v4 benchmark templates and deterministic/integration suites are delivered; full multi-node v4 run with three human approval checkpoints is **on hold per operator direction (P16 暂时不做)**. | Deferred by operator decision (2026-12-28) |
| **Deferred Template** | **`video.product_promo@1.0.0` MVP** | Separate follow-on workflow; input/output contracts, production stages, five QA dimensions, fixtures and acceptance suite are unbuilt. | On hold per operator direction |
| **Deferred Operations** | **P26 Phase 2 (`P26.7` Auto-Rollout Scheduler)** | `DeploymentProfileV1.upgrade_policy` schema (default `plan_only`) and disabled-by-default `FleetAutoRolloutScheduler` landed at `5799de8` (2026-12-23); background polling & approval-gated live execution remain deferred/opt-in. | Deferred / Opt-in |
| **Closed by Operator Confirmation** | **P13.8 Generic Node Deployment / Live VPS Prototype G** | Operator confirmed on 2026-12-28 that P13.8 no longer requires separate test validation because it has already been verified in practice. | Closed (operator confirmed verified) |
| **Operational Follow-ups** | **P21 Bundle Signing & Offline Wheelhouse / P22 RPM Pacing** | Ed25519 `.kdkwf` bundle signature verification, offline Python wheelhouse mirrors, and per-key token-bucket RPM pacing remain optional follow-ups. | Low (optional hardening) |
| **Deferred Distribution** | **P17.2–P17.3 & P17.7 Static Three-Package Builds** | Static compile-time tree-shaken `dist/lite`, `dist/standard`, `dist/pro` npm packages, per-edition update artifacts/rollback verification, and standalone edition distribution docs (runtime edition profiles & MCP filtering are already complete). | Deferred until external multi-package distribution is needed |
| **Deferred Enterprise** | **P19 Track B (`trust_mode: team`)** | Multi-tenant/team quotas & fairness, org-level SLOs, versioned extension SDK docs, enterprise DR runbooks, and cross-version compatibility matrix checks. | Deferred / Opt-in (`trust_mode: team`) |

### Change log

| Date | Item | Change | Verification | Deferred issues |
|---|---|---|---|---|
| 2026-12-28 | P45 Workflow Session Ownership & General↔Ops Specialist Collaboration — shipped in `v0.14.0` and fleet upgraded via Hub | Delivered `9042ac3`, `ae46bcb`, `fcf7fc9`, `3c73f82` and release `v0.14.0` (`4d13685`) on `main` / GitHub: session-bound workflows with cascade deletion and `active_workflow` blockers; chat-scoped workflow cards; `POST /api/agent-chat/workflow-runs`; live polling inline cards & drawer; placeholder-profile `managed` fix; `consult_ops_assistant` same-thread specialist handoff with independent ops bubbles and fixed thread target pinning. Reconciled READMEs, `docs/README.md`, `architecture.md`, `agent-runtime-and-registry.md` (standard specialist pattern & 8-step checklist for future agents), `roles-and-workflows*`, `dashboard-guide*`, `bug-tracker.md` (BUG-049–051) and `roadmap.md`. Cleaned stale dev worktrees/branches/temp files/orphan patch-receiver process on `mac-m5` and `kdk-hub`. | `npm test` 1456 pass / 0 fail, `test:security` 1199 pass / 0 fail, typecheck/build exit 0; CU two-turn same-thread general→ops handoff + `ops.node-remediate` `diagnose_only` + `mode=all` cascade deletion verified; Hub managed `scope: all` rollout of `v0.14.0` succeeded (4 VPS `promoted`, `previous=v0.13.0`, dry-run `already_up_to_date`; Hub user services active). | P44.5 multi-hop header hardening, P26.8 native Windows smoke check (waiting Windows host), P16 (operator deferred), P13.8 closed (operator confirmed verified). |
| 2026-12-28 | P44 Final Whole-Branch Review — Pre-Merge Hardening Wave (5 findings + cleanups) | One commit on `feat/p44-fleet-ops` fixing every final-review finding: (1) stale `executing` ledger reaper `OpsAutonomyRepository.reapStaleExecutingLedger` + `StateStore.opsReapStaleExecutingLedger` (parameterized SQL, only `executing` rows, redacted `ops_stale_executing_reaped` marker), invoked from `dispatcher.init()` `shouldRecover` at a 60-minute threshold after `recoverInterruptedProposals()`; (2) `runHygieneTempCleanup`/`runRetentionQuarantineApply` clamp caller `max_bytes`/`max_items` to `ops-autonomy.yaml` per-run caps (`Math.min` over validated caller values); (3) idempotency identity check — a found ledger row must match `action_kind`, `target_node_id`, and canonical params (sha256 over key-sorted JSON, ignoring only volatile `offline_seconds`/`consecutive_probe_failures`) before any dedup/reopen/in-progress outcome, else `PolicyViolationError('ops_idempotency_mismatch')` with zero side effects; (4) approval→target binding on both paths — W3 `human_gate` maps `target_node_id: '$input.node_id'`, W1 `rem_human_gate` maps `target_node_id` from `collect_snapshot.stats.suggested_remediation` (+ `collect_snapshot` direct dep); stage path requires `reviewInputs.target_node_id === targetNodeId` for restarts (fail closed when missing); Hub-client envelope path (`buildHumanApproval`) re-checks restart target + nodes-scope `target_nodes` coverage against the local persisted stage before attaching `human_approval`; (5) snapshot `view` marker — `buildHubAuthoritativeFleetSnapshot` emits `view: 'local_direct'`, `OpsToolRuntime.getFleetSnapshot` overrides `view: 'hub_client'`/`'local_direct'` per transport, `OPS_TOOL_STATS_SAMPLE.ops_fleet_snapshot` and chat `fleetOverview` compact return carry `view`, `ops_fleet_overview` tool description documents it. Cleanups: `kdk ops ledger --limit` strict `Number.isInteger` parse (rejects `3abc`); §11z workflow IDs corrected to the shipped five (`ops.fleet-patrol`, `ops.hub-guardian`, `ops.node-remediate`, `ops.release-rollout-supervisor`, `ops.system-hygiene`); spec doc gained §13 Approved Implementation Addenda & Trust Model Notes. | Fresh focused gates 2026-12-28: `npx tsc -p tsconfig.json` exit 0; 7-file focused node --test run 79 pass / 0 fail (ops-execute-core 19, ops-workflow-templates, workflow-nested-path, ops-tool-worker-tools, ops-workflows-engine, ops-autonomy-repository incl. reaper + init-source pin, ops-cli incl. `--limit 3abc` + `view` assertions); full `npm run typecheck`, `npm test`, `npm run test:security`, `npm run build` (`dist/dispatcher/cli/index.js` 0755) and `git diff --check` all exit 0 (exact totals recorded in `.superpowers/sdd/2026-12-28-fleet-ops-agent-and-workflows/final-fix-report.md`). | P44.5 (`X-KestrelDock-Via`/`Hop` multi-hop header propagation hardening) remains open; T16 task/test counts remain accurate apart from the added hardening tests; ops schedules stay default disabled. |
| 2026-12-28 | P44 Dedicated Fleet Ops Agent & Automated Operations Workflows — P44.1–P44.4 implemented (`kdk ops` CLI, Task 16 of 16) | Final P44 task delivered the `kdk ops status \| autonomy \| ledger` CLI (`dispatcher/cli/index.ts`, help + `case 'ops'` using `dispatcher.buildOpsToolRuntimeForContext`), new spawn-isolated CLI integration suite `tests/integration/ops-cli.test.ts` (8 tests, temp-`HOME` isolation proving the real `~/.kestreldock` is never written; added to `SECURITY_TEST_FILES`), and roadmap §11z status flip to implemented. Full P44 scope on branch `feat/p44-fleet-ops`: `ops/operator` + `ops-assistant`, `OpsHubClient` + 4 Hub MCP ops tools, `ops-autonomy.yaml` whitelist policy + circuits + ledger, 5 builtin ops workflows + `enabled: false` schedule bootstrap, REST `/api/ops/*` + Dashboard Ops Automation panel. | Fresh worktree gates 2026-12-28: `npm run typecheck` exit 0; `npm test` exit 0 (1439 tests, 1433 pass, 0 fail, 6 expected skips); `npm run test:security` exit 0; `npm run build` exit 0 with `dist/dispatcher/cli/index.js` mode `0755`; `git diff --check` clean. Isolated live Mac→Hub acceptance (temp worktree-build server on Hub port 18791, isolated HOMEs both sides, zero production modification): 12/12 checks — real `OpsHubClient` → `ops_fleet_snapshot` over Tailscale returned `scope: hub_fleet`, `hub_node_id: kdk-hub`, 7 fleet nodes (gcp-us / nanjing-vps / shanghai-vps / tokyo-vps online, mac-m5 online, allen-laptop offline as expected), boolean `managed`/`deploy_enabled` on every entry; fleet preflight first run woke on the real offline-node anomaly and the second identical run deduped to silent; real CLI `kdk ops status` / `--json` / `autonomy` exit 0 against the live Hub. Cleanup verified: temp port closed, temp dirs removed on both hosts, `kdk-serve.service`/`kdk-web.service` still active, real `~/.kestreldock` untouched. | P44.5 (`X-KestrelDock-Via`/`Hop` multi-hop header propagation hardening) remains an open follow-up; ops schedules stay default disabled until the operator enables them. |
| 2026-12-28 | Subagent Proposal Cross-Process Recovery Fix + P44 Ops Agent Roadmap Proposal (BUG-046, BUG-047, BUG-048) | Fixed `SubagentProposalService` constructor killing live running proposals from short-lived `kdk` CLI children on shared SQLite: removed constructor auto-sweep, added `owner_pid` column & liveness check, gated recovery to `dispatcher.init()` `shouldRecover` branch; removed hardcoded `(Hub)` suffix on local node labels in `fleet-ops.ts`; added cross-platform `chmod 0o755` of `dist/dispatcher/cli/index.js` to `npm run build` and set CLI source `0755`. Recorded P44 dedicated Fleet Ops Agent + automated ops workflows proposal in `§11z` (no built-in Hub tool added to general-assistant). | TDD RED (4 expected failures) → GREEN; `npm run typecheck`, `npm run test:security` (incl. 2 new allowlisted suites), `npm test`, `git diff --check` all exit 0. | P44 implementation deferred; general-assistant Hub read-only tool intentionally not added per operator decision. |
| 2026-12-27 | General-Assistant Capability Enhancement & Web Search Presets | Added optional Agent-level `model_backend` + `model_id` pair override (direct backend routing with effective `data_policy` compliance guard), `extra_tools` workspace tool additions (independent agents), and `max_turns` override (1–40, independent agents); `general-assistant` gets a runtime default general-purpose Soul (no researcher local-only citation rule), default `max_turns: 20` and Office read/create tools while keeping `definition.soul` undefined on clear/reset (restore-default semantics preserved); added MCP search presets `duckduckgo` (no API key), `tavily_search`, `brave_search` with API key `envHints` shown in preset modal; full HTTP route → registry → runtime → form roundtrip and Dashboard form controls (backend/model picker, clear override, extra tools, max_turns). Independent review fix `b8dfcd5` skips legacy Role result_schema extraction for independent assistant chat so natural-Markdown replies do not trigger extractor calls or `schema_validation_failed` (with integration regression test). Commits `b71e200`, `cc05f96`, `bdb2a8b`, `b8dfcd5`. | Branch `npm run clean && npm run build`, `npm run typecheck`, full `npm test` (1204 pass / 0 fail / 6 expected skips), full `npm run test:security` (947 pass / 0 fail / 5 expected skips); new security-allowlisted `unit/general-assistant-enhancement.test.js` and `integration/general-assistant-chat.test.js`. | Operator supplies API keys only if choosing Tavily/Brave over free DuckDuckGo preset; `general-assistant` base Role metadata remains `general/researcher` for worker/sandbox baseline while Soul/tools/MCP/model are overridden independently. |
| 2026-12-27 | P41 v3 Full v2 Parity — Phase 4A Acceptance & Phase 4B Legacy Retirement Complete (BUG-044) | Retired legacy v2 completely on branch `phase4b-retire-v2`: deleted `dispatcher/web/ui.ts` and all 22 files under `dispatcher/web/ui/`; `/legacy` and `/legacy/` return `302` to `/` (never legacy HTML); `/` and `/index.html` return `503` with strict CSP and build instruction when Vite dist missing; `KESTRELDOCK_FAVICON_SVG` moved to `dispatcher/web/static-assets.ts`; removed all frontend `/legacy` links, legacy i18n keys and Settings `projects` tab (Settings now Models / Workers / MCP only); renamed zh fleet nav to `节点与运维`. Migrated 26 test files without losing integration test cases (15 integration files test count delta = 0); removed pure legacy string/shell test file and 9 pure legacy script/render test cases; added `dashboard-v3-retire-legacy.test.ts` (3 guard tests including XSS no-innerHTML and security allowlist integrity) to `SECURITY_TEST_FILES`. | `npm run clean && npm run build`, `npm run typecheck`, full `npm test` (1196 pass / 0 fail / 6 expected skips), full `npm run test:security` (939 pass / 0 fail / 5 expected skips), real Chrome CDP 6-workspace E2E on local `kdk web`. | None for v3 parity; roadmap unrelated deferred items remain unchanged. |
| 2026-12-27 | P41 v3 Full v2 Parity — Phase 3 Complete (BUG-042) | Added custom Agent version governance inside `AgentConfigForm` (internal tabs preserving draft state, hidden/disabled for overlays/new agents, save warning on active overwrite and rollout reset): version table with owner/deprecation_note via additive `AgentVersionView` fields, inline reason/note 3–512 validation with `allow_deprecated`, two-step immutable registration validated against real strict 22-key `AgentDefinitionSchema` with locked active owner and no auto-activation, rollout editor (percentage/allowlist/clear, `salt` stripped, `{policy}` envelope, initiator dedupe, candidate filtering), audit event pagination. Added `运行与质量` sub-tab with Runs explorer and detail modal (child-run navigation, artifact downloads), Catalog readiness (`verify=true`, links quality report, capability profile modal), Quality report (real schema bounds 1–365 / 5–100 / 100–5000) and Route Simulator fixed from v2's broken `role/maxPermissionTier/requiredTools` to real `task_class`/`required_tools`. | `npm run typecheck`, `npm test` (1188 pass / 0 fail / 6 expected skips), `npm run test:security` (927 pass / 0 fail / 5 expected skips), 13 new tests in `SECURITY_TEST_FILES`. Independent review and real Chrome E2E evidence recorded in `docs/dev/bug-tracker.md` §3. | Capability unbind/delete sentinel and profile pool lookup remain pre-existing backend follow-ups; Phase 4A/4B pending (P4B behind human gate). |
| 2026-12-27 | P41 v3 Full v2 Parity — Phase 1 & Phase 2 Complete (BUG-039, BUG-040, BUG-041) | Phase 1: fixed Role `mcp_tools` widening, MCP `cwd` loss, Agent `compatibility` roundtrip loss, team run id/results shape mismatch; added full Team/Arena/Schedule editors, agent `chat_exposure`/owner/compatibility editing, skill preview and capability-binding jump, chat delegation toggle and inline workflow/arena cards. Phase 2: native v3 Backends editor (7 presets, multi-key pool, masked-secret preservation, model catalog with merge/filter/toggle/probe/quick capability bind, full capability bindings + `allow_cloud_for_builtin_roles` + highlight focus), Workers editor (inference mode invariants and null-clearing, env/auth_check roundtrip, bulk group/role bind/unbind, L1/L2 vs L3 tests), full MCP manager in Settings (presets, enable toggle, cached tools viewer, config path, `idle_ttl_seconds` blank default consistency). | `npm run typecheck`, `npm test` (1175 pass / 0 fail / 6 expected skips after Phase 2), `npm run test:security` (914 pass / 0 fail / 5 expected skips), 14 new pure-model tests in `SECURITY_TEST_FILES`. Independent whole-branch review and real Chrome E2E recorded in `docs/dev/bug-tracker.md` §3. | Legacy escape-hatch links and Settings `projects` tab intentionally kept until Phase 4B; Phase 3, Phase 4A and human-gated Phase 4B tracked in §11w. |
| 2026-12-27 | Workflow v3 Full Parity, True Catalog Delete & Subagent/Role Binding Preflight — Complete (BUG-038) | Added `DELETE /api/workflows/:id` and `/versions/:ver` end-to-end with active-version, non-terminal run (`queued/running/awaiting_approval/partial`) and inbound `subworkflow` 409 guards, tenant scoping, retained historical run snapshots and `version_deleted` audit events; added coordinator-level `collectWorkflowBindingIssues` preflight enforcing Subagent-only `agentId` and valid Role `roleId`/`subworkflowId`/`compete` bindings at validate/publish across HTTP, MCP and CLI while keeping draft saves unblocked and legacy published runs executable; rebuilt v3 Workflows in native Preact with 4 tabs (catalog/version manager + full Studio with metadata/schema/all-9-kind editors/raw JSON/executor Subagent-Role picker, Run Console with filters/launcher/live status DAG/Resume-Cancel/rich approval/decisions/input_overrides/events/lineage/collaboration, Templates/JSON/3-step Bundle wizard with conflict policies and fixed `install_tools`, Fleet readiness tables/dry-run sync/tool pull), root-level Run Detail modal linked from Inbox/Drawer and removed `/legacy#workflows` link; fixed `publishWorkflowVersion` hardcoded breaking-upgrade flag. | `npm run typecheck`, `npm run build`, `npm test` (1145 pass / 0 fail / 6 expected skips), `npm run test:security` (884 pass / 0 fail / 5 expected skips, all 4 new suites allowlisted), independent review Important fixed RED→GREEN, real mac-m5 Chrome acceptance via Kimi Computer Use with full cleanup to exact baseline. | Minor polish items logged (audit `toState` label, kind-switch inert extra keys ignored by validator, draft option in run version dropdown rejected cleanly by backend). |
| 2026-12-27 | Two-Layer Agent Hierarchy, Role/Subagent CRUD & Daily Subagent Delegation — Complete (BUG-037) | Added `chat_exposure`-layered 5-tab workbench (日常 Agent / 子 Agent / Role 蓝图 / 团队 / 定时任务) with full Role/Group blueprint CRUD, SOUL.md editing, built-in tombstone delete/restore and `role_in_use` guards; added `agent-overlays.yaml` for system agent overlay/tombstone edits (`general-assistant` editable/resettable, protected from deletion); extended AgentDefinition with `soul`, `data_policy`, `delegation_enabled`, `allowed_subagents` and unified independent runtime config (`agent-effective-config.ts`) for Soul/MCP/Skills; added user Skill write/delete REST APIs with reference guards and UI Skill/MCP server editors + Memory panel; wired daily-chat autonomous subagent delegation restricted to `subagent` targets with whitelist, depth<=2 / child<=6 budgets, non-Pro Core fallback and `pi_worker`->`generic_agent` fallback, plus `child_runs` badges and empty-assistant chat guard. | `npm run typecheck`, `npm run build`, `npm test` (1125 pass / 0 fail / 6 expected skips), `npm run test:security` (864 pass / 0 fail / 5 expected skips), `git diff --check`, independent whole-branch review (Critical/Important fixed with RED→GREEN tests) and local mac-m5 Chrome acceptance. | Custom assistant task result JSON still normalized to baseline role result schema (chat text uses summary); role editor MCP allow filters simplified to server-level ['*']; minor items logged in bug-tracker/ledger. |
| 2026-12-27 | Daily Assistant Exposure Separation & Working Indicator — Complete (BUG-035, BUG-036) | Added effective `chat_exposure` (`assistant` / `subagent`, defaulting `local_registry` to `assistant` and built-in roles to `subagent`) exposed in Agent Catalog and editable in Workbench/REST (`PUT /api/agents/:id` strict validation); registered built-in `general-assistant` (`general/researcher`) as the default daily assistant; fail-closed direct agent chat against subagent-only targets before message persistence with HTTP 403 `agent_is_subagent_only`; filtered daily chat selectors to enabled `assistant` agents only while preserving full Agent lists for Workbench/Team/Schedule and isolating thread reuse to matching targets; added immediate user bubble + accessible `role="status"` working indicator (`chat-status.ts`) with spinner and clean success/failure removal. | `npm run typecheck`, `npm run build`, full `npm test` (1093 pass / 0 fail / 6 expected skips), `npm run test:security` (832 pass / 0 fail / 5 expected skips), `git diff --check`, and Kimi Computer Use real-Chrome acceptance (working indicator under 1.5s latency and simulated failure, daily selector containing only `general-assistant`, custom assistant create/chat/subagent-hide + 403 enforcement, subagents working inside Team, cleanup verified). | Workbench form for built-in `general-assistant` is read-only without a dedicated read-only chip; Team-mode working bubble labels by `selectedAgentId`; legacy TUI member picker is not filtered but backend enforces fail-closed; commit/push awaits operator confirmation. |
| 2026-12-27 | BUG-029–BUG-034 Dashboard Agent/Team/Workflow end-to-end hardening | Added pi_worker context consumption for primary and graceful synthesis prompts; normalized chat/team payloads, thread target and cross-Agent reset, custom description labels; fixed team coordinationMode writes, Workflow validate/update/publish order, validated-version retry, published version selection, bundle download/unwrapping, dynamic Inbox, pinnedVersion display; added from-scratch workflow creation, disabled-option filters and schedule status metadata. | Typecheck/build, fake-pi and lifecycle unit tests, full `npm test` (1084 pass / 6 expected skips), `npm run test:security` (823 pass / 5 expected skips). Kimi Computer Use on local Chrome verified chat labels/threads, pi memory recall, cross-Agent reset, display names, pipeline Team create/chat, from-scratch Workflow validate/publish/run/approve, dynamic Inbox removal, pinnedVersion/artifact preview, raw bundle roundtrip, schedule metadata and delete confirmation. Test configuration cleanup verified to zero. | Unrelated backend state machine and non-blocking deferred review minors remain unchanged. |
| 2026-12-27 | BUG-024–BUG-028 Dashboard v3 functional hardening | Added frontend normalization for local node identity, readiness, scheduler and storage; added centralized Agent lifecycle policy, read-only built-ins, disabled-chat guards and confirmed custom deletion without changing REST contracts. Also normalized named SSE snapshots, preserved partial-status version data, and separated local status probes from remote node probes. | Typecheck/build, focused payload/lifecycle/SSE/probe tests, full `npm test` (1073 pass / 6 expected skips), `npm run test:security` (807 pass / 5 expected skips), `git diff --check`. Isolated Chrome verified local probe success, version/readiness/storage values, `0/6` tool slots, built-in read-only controls and disabled-Agent chat denial. | No backend response changes; actual deletion, fleet upgrade and paid L3 inference are outside acceptance. |
| 2026-12-27 | BUG-021–BUG-023 install, dependency and extraction hardening | Normalized all lockfile registry URLs; upgraded MCP SDK/Zod/Hono/HTML parser and migrated Zod 4 object defaults/records; preserved source language and original report context during extraction repair; reconciled P16/P34/P41 tracking and registered fixed bugs. | Standard `npm ci`, zero-vulnerability `npm audit`, typecheck/build, full `npm test` (1066 pass / 6 expected skips), `npm run test:security` (800 pass / 5 expected skips), `git diff --check`; mac-m5 KDK/Web and static asset HTTP 200; real Chinese Scout `run_my59dk4t_cdaed6f4` retained Chinese in raw and structured outputs. | BUG-020, cross-node session cleanup and explicitly deferred roadmap items remain outside this increment. |
| 2026-12-27 | P41 — Conversation-First Web Dashboard v3 (Roadmap Plan) | Added Section 11w (`P41.1`–`P41.5`) to `docs/dev/roadmap.md` specifying the compile-time Vite + Preact + TypeScript static Web Control Plane (`dist/web/`), Conversation-First (Claude/ChatGPT-style) UX, unified Action Inbox, slide-over Context/Artifact drawers, `⌘K` Command Palette, and phased Phase 1 → Phase 4 delivery with zero VPS runtime build dependencies. | Docs-only plan update; `git diff --check` verified. | Implementation (`P41.1`–`P41.5`) queued for phased execution. |
| 2026-12-26 | P40 — Bidirectional Agent ↔ Workflow Synergy (`P40.1`–`P40.5`) | Delivered `agent-memory-consolidator.ts` (`consolidateAgentMemoryEntry`, `extractBlackboardPatchesFromOutput`, `buildRemoteBlackboardContextText`); wired cross-node Blackboard snapshot injection in `TaskExecutionEngine.prepareRemoteDispatch`, Hub-authoritative CAS `blackboard_patches` merge & automatic Workflow→Agent memory consolidation in `WorkflowCoordinator.finalizeStageFulfillment`; added fail-closed `allowed_workflows` on `AgentDefinitionSchema`, `invokeWorkflowForAgent`/`getWorkflowRunSummaryForAgent` gate (allowlist, published, Tenant ACL, depth `< 2`, cycle block), native `invoke_workflow`/`get_workflow_run` tools in `GenericAgentAdapter`, and federated `invoke_workflow_request` handoff + `linkedWorkflows` approval metadata in `AgentTeamService`; added Workflow `kind: 'team'` stage with canonical `PermissionTier` ceiling enforcement (`read < write < execute < deploy < admin`) & `AgentTeamService.runTeamTask` (`modeOverride`); upgraded Agent Studio (`allowed_workflows` picker), Command Center (inline linked Workflow status + Approve/Reject cards), and Workflow Studio (`team`/`compete` DAG & inspector); promoted `p40-agent-workflow-synergy` & `p40-synergy-api` into `SECURITY_TEST_FILES` (127 files). | `npm run typecheck`, `npm run build`, `p40-agent-workflow-synergy` (4/4), `p40-synergy-api` (1/1), `web-ui-modularization` (4/4), `npm run test:runner` (16/16), 127-file `node scripts/run-tests.mjs --security` (exit 0), `git diff --check`, and live multi-node + real Chromium E2E (`5/5 PASS`: Agent Studio `allowed_workflows` save, `team@gcp-us -> agent@mac-m5 -> approval@gcp-us`, auto `wf_*` episodic memory consolidation from `mac-m5`, and live recall on `gcp-us`, 0 JS/console/HTTP errors). | Optional future follow-up: streaming live SSE progress updates inside Command Center linked Workflow cards. |
| 2026-12-26 | P40 — Bidirectional Agent ↔ Workflow Synergy (Roadmap Plan) | Added Section 11v (`P40.1`–`P40.5`) to `docs/dev/roadmap.md` specifying cross-node Blackboard snapshot & Hub-authoritative CAS merge, Workflow→Agent persistent memory consolidation, fail-closed allowlisted `invoke_workflow`/`get_workflow_run` tools with depth/cycle guards and inline Command Center approval cards, and Workflow `kind: 'team'` stage + UI integration, grounded in `v0.10.0` live 6-node fleet test findings. | Docs-only update; `git diff --check` passed; grounded in `v0.10.0` live 6-node fleet QA (10/10 pass). | Implementation (`P40.1`–`P40.5`) awaits operator kick-off. |
| 2026-12-26 | P39 — Full-Stack Agent Customization in Dashboard (Soul, Skills, Granular MCP Subset & Persistent Memory Loop) | Added `RoleRegistry.resolveSkillsForRole()` & Agent-scoped `skills?: string[]` with fail-closed `required_tools ⊆ role.tools` and 32 KiB combined budget; added tri-state `mcp_tools` persistence (`null` inherit / `[]` none / `[...]` tighten-only subset) closing `P33.4`; added automatic `episodic` + `cursor_updates`/`memory_updates` memory consolidation in `AgentTeamService`; added bounded cross-node Hub Agent Soul/memory/extra-skill propagation in `TaskExecutionEngine.prepareRemoteDispatch` (preserving canonical Role enforcement on workers) and fixed platform-wide `tenantId: null` propagation in `AgentTeamService` & `AgentScheduler`; upgraded `agent-studio.ts` with read-only Base Role `SOUL.md` preview, Shared Skill picker + Markdown preview, granular MCP subset picker, and inline Persistent Memory Manager; promoted `tests/unit/p39-agent-full-customization.test.ts` into `SECURITY_TEST_FILES` (125 files). | `npm run typecheck`, `npm run build`, `p39-agent-full-customization` (5/5), `p38-agent-teams-and-arena` (4/4), `p35-agent-scheduler` (6/6), `web-ui-modularization` (4/4), 125-file `node scripts/run-tests.mjs --security` (exit 0), `git diff --check`, and real Chromium E2E (`6/6 PASS`, live `mac-m5` federated memory recall verified, 0 JS/console/HTTP errors). | Optional follow-up: per-Agent memory retention TTL / semantic vector retrieval when namespaces grow beyond 12 active entries. |
| 2026-12-26 | P38 — Dashboard Agent Command Center, Workgroups (Teams) & Multi-Team Arena | Upgraded `AgentRegistry.upsertAgent` / `PUT /api/agents/:id` / `agent-studio.ts` to expose full P33/P36 differentiation fields (`persona_overlay`, `reasoning_style`, `model_tier`, `focus_bias`, `memory_namespace`, `preferred_worker`, `network_scope`, `mcp_tools: []`); added SQLite `agent_teams`, `agent_team_runs`, `agent_chat_messages` + `TeamRepository` + `AgentTeamService` (4 team modes: `collaborative`, `pipeline`, `debate`, `supervisor`, parallel Multi-Team Arena with Judge/human winner selection, and multi-turn conversational threads); added `/api/teams*`, `/api/team-runs*`, `/api/agent-chat*` with tenant ACL; added `command-center.ts` Dashboard view (`Workspace -> Agent Console`, 15th view); promoted 2 new P38 suites into `SECURITY_TEST_FILES` (124 files). | `npm run typecheck`, `npm run build`, `p38-agent-teams-and-arena` (4/4), `p38-command-center-api` (1/1), `web-ui-modularization` (4/4), `module-boundaries` (3/3), 124-file `node scripts/run-tests.mjs --security` (exit 0), `git diff --check`, and live `kdk-web` HTTP smoke checks all passed. | Streaming SSE token-by-token live preview inside Command Center chat bubbles can be added as a UX enhancement. |
| 2026-12-26 | P35 + P36 + P37 — Resident/Scheduled Agents, Multi-Agent `compete` & Profiles, Shared Blackboard & Runtime Delegation | Delivered P35 (`agent_schedules`, `agent_schedule_runs`, `agent_memory_entries`, `cron-parser.ts`, `AgentScheduleService` with Sleep–Wake zero-token preflight/budget/circuit breaker/memory, `/api/schedules` & `/api/agent-memory`, 5 MCP tools bringing total to 81, `kdk schedule`/`kdk memory`, and Dashboard `Schedules` view), P36 (tighten-only `persona_overlay`/`reasoning_style`/`model_tier`/`focus_bias`/`memory_namespace` on `AgentDefinitionSchema`, Workflow `compete` node with `first_verified`/`judge_best`/`synthesize`, Maker–Checker `reworkFeedback` prompt injection, `computeCompetitionQualityBonuses` in `agent-routing.ts`), and P37 (64 KiB CAS `blackboard_json` with namespace write allowlists, `blackboard_read`/`blackboard_patch` & P14.3-gated `delegate_subtask` tools via trusted `DispatchRuntimeOptions`, `/blackboard` & `/collaboration` REST APIs, and Workflow Studio Collaboration panel). Promoted 4 new P35–P37 test suites into `SECURITY_TEST_FILES` (122 files). | `npm run typecheck`, `npm run build`, `npm run test:runner` (16/16), `p35-agent-scheduler` (6/6), `p35-schedules-api` (1/1), `p36-agent-profiles-and-compete` (4/4), `p37-blackboard-and-delegation` (3/3), `web-ui-modularization` (4/4), `module-boundaries` (3/3), `role-groups` (3/3), 122-file `node scripts/run-tests.mjs --security` (exit 0), and `git diff --check` all passed. | Optional follow-ups: visual Agent Studio inputs for P36 profile fields & `compete` node visual stage editor controls in Workflow Studio. |
| 2026-12-26 | P33 Core — Tighten-Only MCP Scoping & Runtime MCP Call Guards (`P33.1`–`P33.3`) | Added per-run MCP duplicate-call cache (`canonicalizeJsonForKey`), 2-failure consecutive circuit breaker, soft per-run MCP call ceiling (`max(4, min(24, maxTurns*2))`) preserving local deliverable tools, and penultimate-turn wrap-up hint in `generic-agent.ts`; added tighten-only `mcp_tools` subset + `narrowRoleMcpTools()` in `agent-registry.ts` and wired it through `agent-operations-service.ts` and `task-execution-engine.ts` (before queueing and inside `executeTask` so `pi_worker` skips `role_uses_mcp_tools` fallback when narrowed to `[]`); promoted `tests/unit/p33-mcp-scoping-and-guards.test.ts` into the 118-file `SECURITY_TEST_FILES` gate. | `npm run typecheck`, `npm run build`, 46/46 targeted tests (`p33-mcp-scoping-and-guards`, `mcp-pool`, `agent-registry`, `agent-capability-profile`, `policy`), `npm run test:runner` (16/16), 118-file `node scripts/run-tests.mjs --security` (exit 0), and `git diff --check` all passed. | `P33.4` (Dashboard Agent Studio MCP subset picker and optional task-level `constraints.mcp_mode`) remains a follow-up. |
| 2026-12-26 | P32.4 Complete — Skill CLI, REST API, Dashboard Picker & Workflow `skillRefs` Pinning | Added `kdk skill list\|show\|validate` and `kdk role create --skills`; added `GET /api/skills`, `GET /api/skills/:domain/:name`, `skills`/`skill_refs` in `GET /api/groups`, and `skills` binding on `POST/PUT /api/roles`; added atomic pre-write skill validation in `RoleManager.saveRole()`; added bilingual shared-skill checkbox picker + inline preview in Dashboard Roles Manager (`views/roles.ts`); pinned deterministic sorted `skillRefs` (`id@version`) into P15 workflow run snapshot `stageBindings` (formal & ephemeral); promoted `tests/integration/p32-role-skills-api.test.ts` into `SECURITY_TEST_FILES` (117 files). | `npm run typecheck`, `npm run build`, `p32-role-skills-api` (4/4), `role-skills` (6/6), `web-ui-modularization` (4/4), `p28-ephemeral-dag-and-remediation` (2/2), `role-groups` (3/3), `npm run test:runner` (16/16), 117-file `node scripts/run-tests.mjs --security` (exit 0), and `git diff --check` all passed. | Runtime workflow digest-drift blocking (when a skill mutates mid-run across nodes) can be layered atop the pinned snapshot `skillRefs` if needed. |
| 2026-12-26 | P32 Core — Standardized, Reusable Role Skill System (`P32.1`–`P32.3`, `P32.5`) | Added `dispatcher/core/skills.ts` (`SkillFrontmatterSchema`, `parseSkillMarkdown`, `resolveAndLoadRoleSkill`, `scanSharedSkillsCatalog`) with YAML frontmatter stripping, `realpath` + `containsPath` containment, 16 KiB/32 KiB size bounds, `sha256` digests, and `required_tools` enforcement; updated `prefix.ts` to render semantic `### Skill: <name>` headings; migrated all 5 built-in skills to `roles/_skills/<domain>/<skill>/SKILL.md` with uniform v1 frontmatter, deduplicated `office/google-workspace`, and reused shared skills across `analyst`, `drafter`, `copy_editor`, and `gworkspace_assistant`; added `userSkillsDir`, `RoleRegistry.listSkills()`, `RoleManager.listSkills()`, and `SaveRoleInput.skills`; isolated `KESTRELDOCK_USER_SKILLS_DIR` in `scripts/run-tests.mjs` and promoted `tests/unit/role-skills.test.ts` into the 116-file `SECURITY_TEST_FILES` gate. | `npm run typecheck`, `npm run build`, 43/43 targeted tests (`role-skills`, `bugfix-audit-regression`, `role-prompt-guidelines`, `agent-capability-profile`, `policy`, `role-groups`), `npm run test:runner` (16/16), 116-file `node scripts/run-tests.mjs --security` (exit 0), and `git diff --check` all passed. | `P32.4` (CLI `kdk skill`, Dashboard Agent Studio skill picker/preview, and P15 workflow `skillRefs` runtime digest pinning) remains a follow-up. |
| 2026-12-25 | Session Hub two-mode deletion and managed asset cleanup | Added explicit `cleanup` and `all` deletion modes with complete session preflight, targeted Lifecycle quarantine, file restore/purge support, exact task-set transaction guards, Tenant isolation, shared Workflow artifact protection, active/pending-approval and remote-node guards, and bilingual two-step Dashboard confirmation. Omitted-mode API deletion remains index-only. | Focused repository, Lifecycle, service, UI, and real P18 HTTP suites passed; `npm run typecheck`, full `npm test`, `npm run test:security`, `npm run deploy:test` (71/71), and `git diff --check` passed. Isolated real HTTP acceptance verified legacy cleanup/permanent modes, active 409, cross-Tenant 404, six-file restore, and six-file final purge using disposable data only. | Cross-node file deletion and asynchronous cleanup remain outside this increment. |
| 2026-12-24 | P30 Complete — Explicit Worker Inference Modes & Verified CLI Execution | Added optional `inference_mode` with KDK-managed, direct local-Backend, and self-managed cloud modes; direct local CLIs retain Backend/model health dependencies without requiring proxy transport; external CLI L1/L2 now yields `reachable_unverified`, with bounded L3/passive execution evidence; federated sanitized mode/model/evidence and registered capability facts; explicit Agent Backend/model requirements filter reasoning Workers while `allow_partial` controls non-complete `tool_runner` degradation; added guided bilingual Dashboard configuration with validation that preserves user input. | Focused config/readiness/P25/P27/P29/REST/CLI/Web tests passed; `npm run typecheck`, build, `test:runner` (14/14), `deploy:test` (68/68), 111-file security gate, full `npm test`, and `git diff --check` passed. Isolated real-Chrome acceptance verified required-mode rejection, preserved inputs, local Backend/model save, DOM badges, and matching REST evidence. | Paid/subscription live inference was not invoked. Per-Worker cloud quota and additional scheduler queue classes remain outside this increment. |
| 2026-12-24 | P29 Complete — Three-Tier Layered Node Readiness (`Node Ready` / `Tool Ready` / `Worker Ready`) | Implemented `P29.1`–`P29.4`: added `NodeReadinessLayersV1` (`node`, `tool`, `worker` with `verified_count`/`unverified_count`/`unavailable_count`), `ModelHealthSnapshot` verification metadata (`verified_at`, `verification_source`, `verification_state`), and strict `sanitizeNodeWorkerHealthProfile` whitelisting (`types.ts`, `worker-health.ts`, `node-federation.ts`); built zero-token TTL-cached `ToolReadinessProber` verifying writable temp dir, readable workspace, real `SandboxProvider.wrapCommand` nonce echo, and passive environmental circuit breaking (`tool-readiness-prober.ts`, `dispatcher.ts`, honoring observation-only `getStatus({ recordObservations: false })`); upgraded `ModelProber` & `ResilientBackendRouter` with `validateInferenceProbeResponse()` rejecting empty, `<think>`-only truncated, HTML error, and mismatched-nonce responses while passively refreshing `verified` state on real successful traffic; wired `VERIFIED_WORKER_SCORE_BONUS` (+25) and optional `minWorkerVerification: 'verified'` gate in `worker-candidates.ts`/`node-federation.ts`, added 3-tier `readiness_layers` badges in `fleet-ops.ts`, `cli/index.ts`, and `node-ops.ts`, and promoted `tests/unit/p29-layered-readiness.test.ts` into `SECURITY_TEST_FILES` (109 files). | `npm run typecheck`, `npm run build`, `p29-layered-readiness` + `worker-health` + `p27-worker-candidates` + `module-boundaries` + `p22-probing-and-pi-proxy` (34/34), `dispatcher` + `remote-federation` + `p29` (22/22), `npm run test:runner` (14/14), `npm run deploy:test` (68/68), 109-file `node scripts/run-tests.mjs --security` (685 pass, 5 expected platform skips, 0 fail), full `node scripts/run-tests.mjs` (0 fail), and `git diff --check` all passed. | Commit/push, release bump (`v0.9.5`), and live fleet rollout await explicit operator instruction. |
| 2026-12-24 | P26.8 Implementation & Linux/Core Verification (`P26.8.1`–`P26.8.5`) | Implemented `scripts/install.sh` managed layout default (`universal.tar.gz`, `SHA256SUMS.txt` + optional `.manifest.json`, tar + tree symlink rejection, SSH `/current` guard, atomic `active-release.json`, `run-kdk-serve.sh` Watchdog, `kdk`/`kestreldock` shims, `--from-dir`/`--install-service`/`--legacy-global`); added `scripts/linux/install-service.sh` (`install\|migrate-managed\|start\|stop\|status\|uninstall`, `systemd --user`, `--system`, macOS `LaunchAgents`); updated `scripts/install.ps1` & `scripts/windows/install-service.ps1` (`New-ManagedWatchdogLauncher`, UTF-8 BOM-free atomic pointer, `ReparsePoint` check, bin shims + User PATH, `.stop-serve` parity, `deployment_runtime` in `status`, `-LegacyGlobal`); updated `resolveBuildGitCommit()` in `remote-server.ts` and `formatUnmanagedAgentNodeGuidance()` in `release-pointer.ts` + `cli/index.ts`; added `tests/unit/managed-installer.test.ts` (promoted to 108-file `SECURITY_TEST_FILES`) and synced 6 EN/ZH docs. | `bash -n` (2 scripts), `npm run typecheck`, `npm run build`, `managed-installer` + `release-pointer` + `remote-deployment-ops` (15/15), `npm run deploy:test` (68/68), `npm run test:runner` (14/14), 108-file `node scripts/run-tests.mjs --security` (681 pass, 5 expected platform skips, 0 fail), full `node scripts/run-tests.mjs` (885 pass, 6 expected skips, 0 fail), and `git diff --check` all passed on `kdk-hub`. | Native Windows PowerShell 5.1/7 parse & `-DryRun` smoke check for `scripts/install.ps1` and `scripts/windows/install-service.ps1` remains to be recorded on a Windows host (`kdk-hub` has no `pwsh`; `coding/tester` policy properly blocks arbitrary PowerShell on `allen-laptop`). |
| 2026-12-24 | P26.8 Scoping & Roadmap Reconciliation (`v0.9.3` / `5799de8`) | Audited proposed bootstrap & cross-platform managed-layout convergence plan against `docs/KDK_DEVELOPMENT_ROADMAP.md` (no architectural conflicts; directly closes the P26 `Bootstrap & Out-of-Band Recovery Line` gap left by `install.sh`/`install.ps1`/`install-service.ps1` global-npm defaults and the `KDK_RELEASE_DIR` name-vs-path mismatch between `cli/index.ts` and `remote-server.ts`). Added Phase 1.5 (`P26.8.1`–`P26.8.5`) and `Acceptance (Phase 1.5 — P26.8)` in Section 11h without rewriting accepted `P26.2` history; updated top baseline (`v0.9.3` / `5799de8`), `P26.7` foundation status, Section 12 delivery order, Progress Table, and Open Work Inventory. | Documentation-only merge; cross-checked against `scripts/install.sh`, `scripts/install.ps1`, `scripts/windows/install-service.ps1`, `dispatcher/cli/index.ts`, `dispatcher/core/remote-server.ts`, `package.json`, `origin/main` (`5799de8`), live 6-node `v0.9.3` health (including `gcp-us` SSH upgrade), and `git diff --check`. | `P26.8` implementation not started yet; native PowerShell 5.1/7 validation for `.ps1` changes requires a Windows host; `kdk-hub` `kdk-serve.service` restart remains an explicit operator action. |
| 2026-12-23 | P28 Complete — Role-First Progressive Disclosure, Ephemeral DAG Hook Convergence, Declarative Fallback Plans & Advisory Proposals | Implemented `P28.1`–`P28.5`: opt-in `explicit_only` on `list_agents` (MCP/REST), Agent Studio `Promote Role → Agent` + collapsible Governance `<details>`, Workflow Studio `roleId`-first binding, `runEphemeralDag` / `startEphemeralWorkflowRun` via `WorkflowPlatformHook` (with Lite/Standard Core P11.4 fallback and `excludeLegacyAgentWorkflows` MCP filter), declarative Role `fallback_plan` with `isolated_worktree` clamp, and `buildFleetReadinessAdvisoryProposals` + fail-closed `executeFleetReadinessProposal`. Also added missing `nodesFile` isolation in `tests/integration/p27-degradation.test.ts` and promoted both P28 suites into `SECURITY_TEST_FILES` (106 files). | `npm run typecheck`, `npm run build`, `module-boundaries.test.js`, `p28-role-first-and-fallback.test.js` (5/5), `p28-ephemeral-dag-and-remediation.test.js` (2/2), `p27-degradation.test.js` (6/6), full 106-file `node scripts/run-tests.mjs --security` (exit 0), `npm run test:runner` (14/14), and `git diff --check` all passed. | Live `kdk-hub` daemon restart/build and `git commit`/`push` remain explicit operator actions. |
| 2026-12-23 | Roadmap Reconciliation (v0.9.2 / `9f00cf6`) & P28 Scoping | Reconciled top metadata, Section 2.3 baseline (`v0.7.2/568c916` → `v0.9.2/9f00cf6`, `google-vps` → `gcp-us`, multi-node `kdk-hub`/`mac-m5` sync), Section 12.1, stale P15 fixture note, and Open Work Inventory audit date; added Section 11j (**P28**: Role-First progressive disclosure, `workflow-platform-hook.ts` ephemeral DAG convergence, declarative Role `fallback_plan`, and Fleet Readiness → P13.6 Advisory Proposal linkage) plus Architecture Decision 27. | Verified against `origin/main` (`9f00cf6`), live `list_nodes`, `package.json` (`0.9.2`), and `git diff --check`. | P28 implementation (`P28.1`–`P28.5`) not yet started; `kdk-hub` daemon restart/build for P27 remains an explicit operator action. |
| 2026-12-23 | P27.7 Authorized Acceptance — Complete with Operator-Accepted Isolated Peer Scope | Passed existing `mac-m5` deterministic `tool_runner` and local oMLX model-bound tasks; exercised real temporary Lite/Pro loopback federation with a model-less Worker, backend-offline CLI routing, fail-closed Worker pins, no-egress marker protection, non-idempotent single execution, and Workflow degradation gates. Updated P27 status, delivery order, progress table, and open-work inventory. | `mac-m5` runs `run_my00ulzk_d0797f35` and `run_my00uvsy_a24185a3` succeeded with `fulfillment=complete`; isolated model-less federation 1/1, Worker routing 5/5, and Workflow degradation 1/1 passed with 0 failures. Final typecheck, build, test-runner 14/14, deployment tests, 104-file security gate (6 expected platform skips), full default suite (the same 6 platform skips plus 1 opt-in live oMLX skip), and `git diff --check` passed. Evidence retained uncommitted under `outputs/p27-live-acceptance-20261223-185932/`. | Operator explicitly accepted isolated loopback peer evidence for closeout; no independent physical peer was registered or contacted. |
| 2026-12-23 | P27.7 Deterministic Security Gates — Complete; Live Acceptance Pending | Promoted seven Worker-health/scheduling/P27 suites into the canonical security allowlist (104 files), made legacy `run-security-tests.mjs` delegate to that gate, added mixed model/CLI pin, local/remote stale Worker, no-egress marker, and non-idempotent single-execution coverage, and fixed stale Worker samples remaining eligible under fresh heartbeat telemetry. | Focused health/scheduling/P27/network/replay tests, `npm run typecheck`, `npm run build`, `npm run test:runner` (14/14), `npm run deploy:test`, `npm run test:security` (104 files, 5 expected platform skips, 0 failures), full `npm test` (6 expected platform/opt-in live skips, 0 failures), and `git diff --check` passed. | P27.7 remains unchecked pending separately authorized live `mac-m5` and model-less/tool-only peer acceptance; no live node was called. |
| 2026-12-23 | P27.6 Routing Explainability & Operator UI — Complete | Added compact MCP/CLI fulfillment and selected-Worker diagnostics, bounded secret-redacted degradation reasons, bilingual Dashboard non-complete badges and safe first-five route-candidate summaries, Workflow stage Worker/fulfillment presentation, and Fleet Readiness selected-pair/requirement snapshots using existing placement contracts. | Focused Web/P15/P24/P27 tests (19/19), `npm run typecheck`, `npm run build`, `npm run test:runner`, full `npm test`, and `git diff --check` passed. | P27.7 security suite promotion and authorized live mac-m5/model-less peer acceptance remain open. |
| 2026-12-23 | P27.5 Universal Degradation & Fulfillment — Complete | Added versioned Role fallback plans, `complete`/`partial`/`context_only` task fulfillment persisted through existing audit JSON, primary/legacy compatibility, Writer context-only fallback, Office structured/template classification, and Workflow default degradation rejection with explicit acceptance and downstream metadata. | Focused P15/P27/Writer/federation/StateStore tests, `npm run typecheck`, `npm run build`, `npm run test:runner`, full `npm test`, and `git diff --check` passed. | P27.6–P27.7 remain open. |
| 2026-12-23 | P27.2–P27.4 Routing Capability Contracts — Complete | Added P13.7 route requirements and bounded candidate/freshness evidence; Workflow ready-Worker facts, pair/requirement snapshots, actual stage pinning and reassignment cleanup; `supports_vision`, min-output and explicit vision gates; and policy-safe local-model ranking. | Focused P11/P15/P24/P27/scheduling tests, `npm run typecheck`, `npm run build`, `npm run test:runner`, full `npm test`, and `git diff --check` passed. | P27.5–P27.7 remain open. |
| 2026-12-23 | P27.1 + P27.2–P27.4 Worker-Aware Routing Foundations — Complete | Added per-Role/per-Worker readiness and federation sanitization, deterministic `(node, worker)` candidate evaluation with explicit-pin/network guards, local and remote execution-pair binding, bound-model and `supports_tools` gates, Workflow aggregate-readiness placement, and P27 unit/integration regressions. | Focused P27/P20/P25/federation tests, `npm run typecheck`, `npm run build`, `npm run test:runner`, full `npm test`, and `git diff --check` passed on the isolated feature worktree. | Full P27.2 candidate/evidence contracts, P27.3 Workflow snapshots, P27.4 context/output/vision/local ranking, and P27.5–P27.7 remain open. |
| 2026-12-23 | P27 Worker-Aware Task Allocation, Capability-First Placement & Explicit Tool-Runner Degradation — Added to Roadmap | Audited `dispatcher.ts`, `worker-health.ts`, `worker-registry.ts`, `node-federation.ts`, P13.7 capability matching, P20 multi-Worker routing, P25 readiness telemetry, and `zero-model-fallback.ts`; added Section 11i with P27.1–P27.7, Architecture Decision #26, delivery/status/inventory entries, requirement-driven `(node, worker)` selection, per-Worker backend dependencies, local/model-specific positive selection, and user-selected universal automatic `tool_runner` degradation with explicit `complete` / `partial` / `context_only` fulfillment. | Documentation-only change; source findings cross-checked against current TypeScript and Role YAML; section/order/status/inventory references inspected and `git diff --check` passed. No runtime behavior changed. | P27 remains Proposed / Not started; implementation, automated security gates, and authorized live `mac-m5` acceptance are pending. |
| 2026-12-22 | P26 Unified Fleet Release & Safe Node Auto-Upgrade — Phase 1 Complete (pending live canary) | Revised P26 to atomic `active-release.json` + local Watchdog self-healing rollback + multi-line consolidation (`P26.1`–`P26.6` active, `P26.7` deferred). Implemented `%LOCALAPPDATA%\KestrelDock` Windows default install root & legacy `global-npm` migration (`deployment-profile.ts`, `cli/index.ts`, `deployment-adapters.ts`); assembled `KdkAgentDeploymentTransportProvider` in `Dispatcher` with secret-free transport diagnostics (`dispatcher.ts`, `node-federation.ts`); added `release-pointer.ts` with PS 5.1 BOM-tolerant reads/BOM-free writes, `kdk serve` startup promotion, and `install-service.ps1 -Action migrate-managed`; implemented authenticated target-bound idempotent `POST /ops/deployment` (`agent-deployment-handler.ts`, `remote-server.ts`) and `deployment_runtime` telemetry in `/health` & `/federation/info`; added `verifyAndCacheReleaseTarball` & routed `ReleaseUpgradeManager` through `DeploymentCore` removing legacy `shell_exec` `npm install -g` execution; registered 3 new P26 security/contract suites (97 total). | `npm run typecheck`, `npm run build`, `npm run deploy:test`, focused P26 suites (13/13 post-BOM-fix), `node scripts/run-tests.mjs --security` (97/97 allowlisted files, exit 0), `git diff --check`, and real `allen-laptop` Windows PowerShell `5.1.26100.10248` parser check + `-Action migrate-managed -DryRun` passed. | No live node modified or upgraded; `allen-laptop` live migration & canary acceptance (`P26.6`) wait for next verified release and explicit operator authorization; `P26.7` auto-rollout scheduler deferred. |
| 2026-12-22 | P25 Worker Credential Governance, Layered Readiness Probing & Unified ACP Execution — Complete | Audited `P25.1`–`P25.4` and completed `P25.5`–`P25.6`: fixed secret redaction (`redactSensitiveText`) across `auth_hint`, circuit reasons, `liveSmokeTestWorker` output/errors, and remote federation sanitizer; added automatic `authCache`/`circuitBreakers` invalidation on `saveWorker`/`setWorkerEnabled`/`deleteWorker`; scoped preset `acp_args` inheritance so custom binary overrides don't execute mismatched ACP flags; added `CliWorkerAdapter` circuit-open fast-fail (preserving Dispatcher `fallback_on_error` + `idempotent` gates) and sandbox `allowLoopbackPort` forwarding for `use_node_backend_proxy`; implemented `P25.6` unified `protocol: 'cli' | 'acp'` stdio JSON-RPC execution (`initialize` → `session/new` → `session/set_mode` `plan`/`auto` → `session/prompt` → `session/update` streaming → `session/cancel` on abort) across `CliWorkerAdapter`, `WorkerRegistry.liveSmokeTestWorker`, CLI (`--protocol`/`--proxy`), REST (`PUT /api/workers/:id`), and bilingual Web Dashboard UI (L1/L2/L3 badges, cooldown timer, `auth_hint`, Live Smoke Test button, Workflow Studio `workerIssues`); added `tests/integration/p25-cli-worker-circuit-breaker.test.ts` + expanded `tests/unit/p25-worker-readiness-and-auth.test.ts` and promoted both into `SECURITY_TEST_FILES` (93 files). | `npm run typecheck`, `npm run build`, `external-workers` (4/4), P25 unit (10/10) + integration (2/2), `web.test.js`, `module-boundaries`, `test:runner` (12/12), `deploy:test` (62/62), `node scripts/run-tests.mjs --security` (93/93 files), and `git diff --check` all passed. | Commit/push & release rollout await operator confirmation. |
| 2026-12-22 | P24 Adaptive Role-Readiness Workflow Placement & Federated Tool Collaboration — Complete | Implemented `P24.1`–`P24.5`: added bound-backend `active_state`/`bound_*` in `worker-health.ts` and P13.7 `backend.summary.active_health` + `ready_count` (preserving legacy `backend_summary.state` monitoring); added direct `node.roleId`, `placement.roleReadinessPolicy`, automatic role-readiness & `custom_tool_run` requirement compilation, `missingRoles`, and `backendSummaryHint` in `workflow-definition.ts`; added read-tier `custom_tool_get` with SHA-256 & secret-hygiene refusal; implemented `getWorkflowFleetReadiness()`, Hub → node SHA-256 incremental `syncWorkflowToolsToNodes()`, and node → Hub `pullCustomToolFromNode()` with stage-scoped SHA-256 version promotion & `tools_synced`/`tool_pulled` audit events; wired CLI (`fleet-readiness|sync-tools|pull-tool`), 3 MCP tools (`73` total), REST APIs, and Workflow Studio UI; promoted `p24-adaptive-placement-and-tool-sync.test.ts` and `p24-workflow-fleet-sync-api.test.ts` into `SECURITY_TEST_FILES` (91 files). | `npm run typecheck`, `npm run build`, P24 unit+integration (5/5), `npm run test:runner` (12/12), `npm run deploy:test`, `node scripts/run-tests.mjs --security` (91/91 files), and `git diff --check` all passed. | Live fleet rollout (`git push` / new release) awaits operator confirmation. |
| 2026-12-21 | P13.1 Linux Sandbox Closeout & P13.8 Windows Deployment Adapter — Complete | Closed remaining P13.1 Linux items: added `scripts/linux/setup-bwrap-apparmor.sh` (narrowly scoped `/etc/apparmor.d/bwrap` profile keeping `apparmor_restrict_unprivileged_userns=1` and non-root `ubuntu` service account), implemented `dispatcher/platforms/linux-inference-broker.ts` (`startLinuxInferenceBroker` Unix-socket allowlisted inference-only broker mounted inside `bwrap --unshare-net` at `/tmp/.kdk-broker/inference.sock` with honest `linux_bwrap_network_none_broker:readonly_local_only` reporting) and `diagnoseLinuxBwrapAvailability()`; added `WindowsScheduledTaskDeploymentAdapter` (`windows_scheduled_task`) in `deployment-adapters.ts`, `deployment-profile.ts`, and `deployment-strategy.ts`; promoted `tests/unit/linux-sandbox-broker.test.ts` and `tests/unit/windows-deployment-adapter.test.ts` into `SECURITY_TEST_FILES` (89 files). | Live-verified unprivileged `bwrap` + `LinuxInferenceBroker` filesystem/PID/network/cleanup boundaries under `ubuntu` UID 1000 on `kdk-hub`; `npm run typecheck`, `npm run build`, `test:runner` (12/12), `deploy:test` (57/57), `--security` (89/89 files), and `git diff --check` all passed. | P16 remains on hold per user direction; remote browser Dashboard auth UX, static 3-package builds (`P17.2–17.3/17.7`), and `P19` Track B remain optional/deferred. |
| 2026-12-21 | Roadmap & Codebase Full Audit Reconciliation | Audited `docs/KDK_DEVELOPMENT_ROADMAP.md` against `main` (`568c916`, `v0.7.2`) and live 7-node fleet: updated stale header/Section 2.2/2.3/3.1/12 baselines (removing outdated `v0.4.13`/`v0.7.1`, P12 pending, and "no Windows test environment" text), reconciled P17.1 & P17.4 runtime-implemented checkboxes against `edition-profile.ts` and `mcp-tool-groups.ts`, added P20 & P23 to Section 12 delivery order, and published the code-verified **Remaining Undeveloped / Open Work Inventory** table in Section 14. | Cross-checked all `- [ ]` checkboxes against `dispatcher/` (`126` TS files), `roles/`, and `scripts/`; `git diff --check` passed. | Tracked cleanly in the Section 14 Remaining Work Inventory (`P13.1 Linux`, `P16`, `P13.8 Windows adapter`, remote Dashboard browser auth UX, `P17.2–17.3/17.7`, `P19B`). |
| 2026-12-21 | P23 Windows Platform Parity, Native Sandboxing (`windows_restricted`), Runtime Fixes & Live `allen-winpad` Validation — Complete | Implemented `P23.1`–`P23.6`: fixed Windows `shell_exec` quoting/UTF-8 (`cmd.exe /d /s /c "chcp 65001>nul 2>nul & ..."` + `windowsVerbatimArguments: true` + `taskkill /T /F`), `PATHEXT`-aware binary probing + 0-byte `Microsoft\WindowsApps` stub rejection + Windows CJK fonts + Git for Windows semver & `python` fallback + non-blocking `os.cpus()` utilization; hardened `sandbox-paths.ts` with Windows drive/case/`\\?\` normalization and ancestor symlink/NTFS Junction validation; added `windows-generic` profile, `WindowsRestrictedSandboxProvider` (Win32 Job Object `KILL_ON_JOB_CLOSE` with `CREATE_SUSPENDED` + `STARTF_USESTDHANDLES`, isolated temp dir cleanup, sanitized env, `readonly_local_only` mutation guard exit `126`, honest `windows_job_restricted_host_net:<profile>` reporting) and `WindowsPlatformProvider`; delivered `scripts/windows/install-service.ps1` + updated `docs/MULTI_NODE_FEDERATION.md`, `docs/GETTING_STARTED.md`, and `docs/ARCHITECTURE.md` Section 3.1 capability matrix; promoted `windows-sandbox.test.js` & `windows-probes.test.js` into `SECURITY_TEST_FILES` (87 files). | Verified on both Linux `kdk-hub` (`npm run typecheck`, `npm run build`, `test:runner` 12/12, `deploy:test` 57/57, `--security` 87/87 files, `git diff --check`) and live Windows 11 `allen-winpad` (`win32/x64` `10.0.26300`: 23/23 native tests passed with 0 skipped covering Win32 Job Object tree-kill, RO workdir exit `126`, NTFS Junction/drive-case overlap rejection, quoted UTF-8 Chinese `shell_exec`, accurate capability probes, `docker` fail-closed, and `install-service.ps1 -DryRun`). | Linux unprivileged Bubblewrap & local-inference broker items under P13.1 remain open; upgrading live running `allen-winpad` / `kdk-hub` daemons to a new release awaits operator authorization. |
| 2026-12-21 | P23 Windows Platform Parity & Native Sandboxing — Added to Roadmap (resumes P13.1 Windows track) | Onboarded real Windows 11 test node `allen-winpad` (`win32/x64`, `10.0.26300`, Tailscale `100.84.233.90:8790`) and audited `dispatcher/platforms/`, `dispatcher/adapters/tool-worker.ts`, and `dispatcher/core/node-capability-probes.ts` on `v0.7.2` (`f998899`); added Section 11e (`P23.1`–`P23.6`), Architecture Decision #23, and updated P13.1 status covering `shell_exec` Windows quoting/UTF-8 fixes, `PATHEXT` + CJK font capability probes, Windows drive/case & NTFS Junction path hardening, native `windows_restricted` Job Object sandbox provider, Windows background service helper, and live `allen-winpad` validation. | Audited live `allen-winpad` probes/tasks and `v0.7.2` source on `kdk-hub`; `git diff --check` clean. | Ready to begin `P23.1`–`P23.6` implementation; Linux Bubblewrap & inference-broker items under P13.1 remain open. |
| 2026-12-21 | P22 Resilient Multi-Key Model Pools, Active/Passive Probing, Fallback Chains & Loopback Proxy — Complete | Implemented P22.1–P22.6: extended `backend-store.ts`/`types.ts` with backward-compatible `api_keys[]`, `key_strategy`, `compat`, `models[]` (`enabled`, `priority`, `supports_tools`), `probe` config, and capability `fallbacks[]`; added structured `BackendHttpError` & `compat` suppression in `openai-compat.ts`; built `ResilientBackendRouter` (Level-1 key rotation/cooldown + Level-2 fallback chains + strict `data_policy`/`network_scope` filtering + `backend_failover` events), `ModelProber` (quota-safe active chat/tools probe for enabled models + passive tracking), and `LoopbackModelProxy` (`127.0.0.1` per-run Bearer auth SSE/JSON proxy wired into `PiWorkerAdapter` with zero on-disk cloud keys & intact `no_net` sandboxing); added REST `/api/backends/{health,:name/models/probe,:name/models/:modelId,:name/keys/:keyId}`, CLI `kdk backends list|health|probe|model enable/disable`, Dashboard multi-key/probe/fallback UI with NVIDIA NIM & Groq presets, and promoted `p22-resilient-router.test.ts` + `p22-probing-and-pi-proxy.test.ts` into `SECURITY_TEST_FILES`. | `npm run typecheck`, `npm run build`, P22 suites + `module-boundaries` + `user-backends` + `web` (17/17), `deploy:test`, `test:runner`, `--security`, and full `scripts/run-tests.mjs` all passed; `git diff --check` clean. | Optional per-key token-bucket RPM pacing in high-throughput team deployments can be tuned under P19 Track B. |
| 2026-12-21 | P22 Resilient Multi-Key Model Pools, Active/Passive Probing, Fallback Chains & Loopback Proxy — Added to Roadmap | Audited `backend-store.ts`, `openai-compat.ts`, `generic-agent.ts`, `pi-worker.ts`, and Linux/macOS sandbox network isolation (`bwrap --unshare-net` / Seatbelt) on `d8089f4`; added Section 11d (`P22.1`–`P22.6`) and Architecture Decision #22 covering Level-1 per-backend `api_keys[]` pools with independent cooldowns and vendor `compat` flags, Level-2 capability `fallbacks[]` chains with strict `data_policy` enforcement, explicit per-model `enabled` switches with quota-safe active + passive probing (including `supports_tools` detection), and a run-authenticated `127.0.0.1` Loopback Model Router Proxy so `pi_worker` runs with zero internal config, zero on-disk keys, intact `no_net` sandboxing, and mid-run failover. | Verified against synced `main` (`d8089f4`) source files; `git diff --check` clean. | Implementation pending operator green-light (`P22.1` → `P22.6`). |
| 2026-12-20 | P21 Portable Workflow Bundles, `runtimeDependencies` Preflight & Web Dashboard Sharing — Complete | Implemented P21.1 (`WorkflowRuntimeDependenciesV1`, `dispatcher/pro/workflow-bundle.ts`, SHA-256 integrity, Zip-Slip/symlink/10 MiB guards, `secret-hygiene.ts` export sanitizer), P21.2 (P13.7 `node-capabilities.ts` keys + `probeLocalRuntimeDependencies()` + `resolveWorkflowPlacementV1` per-node `dependencyDiff` + Hook/Engine pass-through), P21.3 (Core/Pro Hook, `WorkflowPlatformCoordinator`, 4 MCP tools in `MCP_TOOL_GROUPS.workflow`, `kdk workflow export|inspect-bundle|install|uninstall`), P21.4 (Web Dashboard REST `/api/workflows/:id/versions/:ver/bundle`, `/api/workflows/bundles/inspect|import` + Workflow Studio Export Bundle & 3-Step Import Quarantine Wizard), and P21.5 (`p21-workflow-bundle.test.ts` + `p21-dashboard-bundle-share.test.ts` promoted into `SECURITY_TEST_FILES`) | `npm run typecheck`, `npm run build`, P21 unit+integration (11/11), `role-groups.test.js` (70 MCP tools), and full `scripts/run-tests.mjs --security` (80/80 files) all passed; `git diff --check` clean | Ed25519 bundle signing & offline wheelhouse mirrors remain deferred follow-ups |
| 2026-12-20 | P21 Portable Workflow Bundles & Web Dashboard Cross-User Sharing — Added to Roadmap | Researched multi-node workflow portability (`topic-to-narrated-video`) and Workflow Studio (`dispatcher/web/ui/views/workflows.ts`, `dispatcher/web/server.ts`); added Section 11c (P21.1–P21.5) and Architecture Decision #21 covering `runtimeDependencies`, `.kdkwf` bundle manifest, P13.7 capability probe extensions (`binary.*`, `custom_tool.*`, `runtime_env.*`) + `dependencyDiff` preflight, CLI/MCP bundle install lifecycle, and Web Dashboard sanitized export + quarantined 3-step import wizard for cross-user sharing | Roadmap design review & `git diff --check` passed on `kdk-hub` | Implementation scheduled on `kdk-hub` (P21.1 → P21.5); Ed25519 bundle signing & offline wheelhouse mirrors deferred to follow-up |
| 2026-12-20 | P20 Per-Role Multi-Worker Execution & Network-Scoped Routing — Added to Roadmap | Audited `registry.ts`, `policy.ts`, `worker-registry.ts`, `agent-registry.ts`, `dispatcher.ts`, and `cli-worker.ts`; verified feasibility and added Section 11b (P20.1–P20.5) plus Architecture Decision #20 covering Role/Group `allowed_workers` + `default_worker`, tighten-only `data_policy`/`network_scope` coexistence for `local_only` and `allow_egress` workers, allowlist-bounded Agent/Task worker selection, network-safe fallback, P13.7 placement wiring, and bulk-binding CLI/Dashboard UX. | Verified against `main` (`c12c27b`) source files on `kdk-hub`; `git diff --check` clean. | Implementation pending operator green-light (P20.1–P20.5). |
| 2026-12-20 | P18 Web Dashboard Control Plane v2 (Phase 0–3) — Complete | Phase 0: modularized Dashboard v2 into `dispatcher/web/ui/{styles,shared-client}.ts` and `dispatcher/web/ui/views/{agent-studio,workflows,node-ops,sessions}.ts` with strict safe DOM/SVG helpers and ARIA tablists. Phase 1: added `AgentRegistry.deleteAgent()`, `PUT/DELETE /api/agents/:id`, `GET /api/workflows/templates`, Agent Studio (upsert/delete, P11.6 version lifecycle, Route Simulator), and Workflow Studio (catalog, templates, import/export, live `validate`, zero-dep layered SVG DAG viewer, draft->validate->publish/rollback, Run/Approval/Lineage console). Phase 2: added `NodeFederationManager.resetNodeCircuit()`, `POST /api/nodes/:id/circuit-reset`, `GET /api/fleet/sync/plan`, and 4-tab Node Control Plane panel (health/circuits, dry-run sync plan, federated capabilities, interactive placement matcher). Phase 3: added backward-compatible SQLite `sessions` table & `tasks.session_id`, tenant-isolated `/api/sessions` CRUD + `/timeline` + `/dispatch` + `/promote` REST APIs, and first-class `Sessions` Dashboard view. Promoted `tests/integration/p18-dashboard-control-plane-v2.test.ts` into `SECURITY_TEST_FILES` (76 files). | `npm run typecheck`, `npm run build`, `npm run deploy:test` (55/55), `npm run test:runner` (12/12), `node scripts/run-tests.mjs --security` (76 files: 489 passed, 1 macOS-only skipped, 0 failed), full `node scripts/run-tests.mjs` (112 files: 692 passed, 2 skipped, 0 failed), and `git diff --check` passed | P16 (`video.product_promo` MVP) is Next; P17.2–P17.3 & P19 Track B remain deferred |
| 2026-12-20 | User-level model backends, cloud API keys & built-in role cloud policy — Complete (`58d3d0f`) | Added `dispatcher/core/backend-store.ts` (`~/.kestreldock/backends.yaml` with `0600` permissions, `api_key_env` / `${ENV}` resolution, and secret masking), merged user backends and capability bindings in standalone and federated `loadConfig()`, added `allow_cloud_for_builtin_roles` & `role_policy_overrides` in `RoleRegistry` (keeping `vision_inspect` roles `local_only` unless overridden), wired hot-reloadable `reloadBackends()` / `testBackendConfig()`, and added `/api/backends` routes + Dashboard **Models & API Keys** view | `npm run build` passed; new `tests/unit/user-backends.test.ts` passed (3/3); `personal-trust-mode`, `edition-profile`, `tool-permissions`, `mcp-tool-groups`, and `mixed-edition-federation` suites passed | Running `kdk-serve.service` on `kdk-hub` requires a manual restart to serve the newly built `dist/` Dashboard UI |
| 2026-12-20 | Sprints 1–3: P19 Track A + P17.5 Hub Node Switcher + P17.6 Mixed-Edition CI — Complete | Sprint 1: added automated stale sandbox temp-dir cleanup (`runtime-hygiene.ts`, startup pass, `kdk hygiene`, `GET /api/hygiene`), Hub/Worker process memory (`rss_bytes`, `heap_used_bytes`) in `/api/status` and `metrics.ts`, and SHA-256-verified online SQLite (`VACUUM INTO`) + YAML backup/verify/restore (`backup-manager.ts`, `kdk backup create\|verify\|restore`). Sprint 2: added per-node federation circuit breaker & exponential cooldown in `NodeFederationManager` preserving `data_policy`/`trust_zone` boundaries, plus concurrent multi-workflow soak, fault-injection, and abrupt `SIGKILL` SQLite WAL + P15 workflow crash-recovery tests. Sprint 3: added star-topology Hub fleet context & verification (`fleet-ops.ts`, `GET /api/fleet/context`, `GET /api/fleet/verify`), bilingual Dashboard Node Switcher (`#hubNodeSwitcher` + `#hubNodeContextBanner` with explicit `node_selection_does_not_change_authorization` notice), `kdk fleet status\|verify\|sync` excluding `mac-m5`/development nodes by default, and P17.6 `mixed-edition-matrix` (`[lite, standard, pro]`) CI job in `.github/workflows/ci.yml`. Promoted all 3 new test suites into `SECURITY_TEST_FILES` (74 files). | `npm run typecheck`, `npm run build`, `node --test scripts/run-tests.test.mjs` (12/12), `node scripts/run-tests.mjs --security` (74 files: 483 passed, 1 macOS-only skipped, 0 failed), full `node scripts/run-tests.mjs` (110 files: 686 passed, 2 macOS-only skipped, 0 failed), and `git diff --check` passed | P17.2–P17.3 static 3-package builds and P19 Track B enterprise multi-tenant governance remain deferred; live VPS/`mac-m5` daemon rollout awaits explicit operator authorization; P16 (`video.product_promo` MVP) is Next |
| 2026-12-20 | Roadmap Reprioritization (Stability First) | Per user direction, deprioritized P16 (`video.product_promo` MVP) behind system optimization, stability, and Hub multi-node operations; split P19 into elevated Track A (test isolation, disk/sandbox hygiene, failover/recovery soak tests, lightweight backup/restore) and deferred Track B (multi-tenant enterprise governance); elevated P17.5 (Hub Node Switcher) & one-command fleet ops as active milestones. | Verified updated Section 8, 9, 11, 12, and 14 consistency on `kdk-hub`. | P16 queued after stability gate; P17.2–P17.3 & P19 Track B remain deferred. |
| 2026-12-20 | Roadmap Audit & Revision (`4b58508`) | Reconciled roadmap against actual `main` codebase: updated baseline to `v0.4.13 / 4b58508`; corrected P12.3–P12.6 / P13.3–P13.6 status from `Not started` to `Complete`; marked P15 `Complete`; added completed Personal & Small-Team Simplification (P0–P2) workstream and Architecture Decision #19; refocused P17 on Hub Node Switcher (P17.5) & fleet restart ergonomics while deferring static 3-package builds (P17.2–P17.3); calibrated P18/P19 for personal-first defaults with opt-in `trust_mode: team` governance. | Cross-checked against `dispatcher/`, `git log`, and dual-node test runs on `kdk-hub` & `mac-m5` (11/11 personal-trust-mode, 36/36 core, 13/13 federation integration tests passing). | P13.1 Windows sandbox remains deferred; P15 `cli.demo@1.0.0` host-DB test isolation cleanup; live daemon restart on `kdk-hub` / `mac-m5` / VPS nodes. |
| 2026-12-20 | P14 Agent Execution Fabric (P14.1–P14.6) — Complete | Completed full Pro Agent Execution Fabric runtime wiring across Core/Pro boundary (`ExecutionFabricHook`, `ProAgentExecutionFabric`, `dispatcher/runtime.ts`): P14.1 frozen `TaskContractV1` admission, legacy adaptation, role-policy & child non-escalation; P14.2 explicit runtime state/stop-reason tracking, hard turn/tool-call/token/wall-time/output-byte budgets, SQLite checkpoints, tool idempotency & replay safety guards, sanitized execution events; P14.3 constrained local plan revisions and bounded Dispatcher-mediated child delegation blocking direct peer bypass; P14.4 tenant-isolated bounded context assembly (`agent_context_entries`), SHA-256 `artifact_ref` propagation, opt-in `long_term` governance, and prompt injection into `GenericAgentAdapter`; P14.5 mandatory deterministic pre-success result verification, independent evaluator support blocking self-evaluation, 8-category failure classification, bounded retry/alternate-Agent/human-escalation recovery planning, and strict isolation from historical quality metrics; P14.6 read-only Agent Catalog & Runs REST APIs (`/api/agents/catalog`, `/api/agents/runs`, `/api/agents/runs/:runId`) with remote Gateway tenant ACL and bilingual (EN/ZH) Dashboard Agents observability view linking to P13 Trace Timelines and Quality Reports. Promoted all 7 P14 test suites into `SECURITY_TEST_FILES` (65 files) | `npm run typecheck`, `npm run build`, `node --test scripts/run-tests.test.mjs` (12/12), `node scripts/run-tests.mjs --security` (65 files: 458 passed, 1 macOS-only skipped, 0 failed), full `node scripts/run-tests.mjs` (105 files: 661 passed, 2 macOS-only skipped, 0 failed), and `git diff --check` passed | No live VPS or `mac-m5` deployment performed; P15 Workflow Platform Core remains Next |
| 2026-12-20 | P13.8 Generic Node Deployment Platform (P13.8.2–P13.8.8) — Complete | Implemented callback-scoped secret resolver (`DefaultDeploymentSecretResolver`), strict non-shell SSH driver (`SubprocessSshDeploymentDriver`), authenticated KDK Agent channel (`FederationKdkAgentDeploymentChannel`), unified `DeploymentCore` lifecycle with exact-commit verification, automatic rollback and secret-safe audit records, standard `linux_systemd`/`macos_launchd`/`container_runtime` adapters excluding `purpose: development`/`mac-m5`, generic `GenericLegacyMigrationManager` (`inspect`/`plan`/`apply`/`rollback`), tenant-scoped versioned `DeploymentStrategyStore` with approval fingerprints and non-shell hook allowlist, `DeploymentLockManager` with stale-lock recovery and `DeploymentRolloutController` with `stable`/`canary` channels and fail-stop, dynamic `--registry`/`--profiles` resolution in `scripts/deploy/push-release.mjs`, and promoted all 5 P13.8 test suites into `SECURITY_TEST_FILES` | `npm run typecheck`, `npm run build`, `scripts/deploy/*.test.mjs` + `scripts/run-tests.test.mjs` (67/67 passed), `npm run test:security` (58 files: 429 passed, 1 skipped, 0 failed), full `npm test` (93 files: 620 passed, 2 skipped, 0 failed), and `git diff --check` passed | Live four-VPS rollout (Prototype G) intentionally not executed without separate operator authorization (Rule 8); Windows deployment adapter/testing remains deferred with P13.1 |
| 2026-12-20 | P13.9 Multi-Edition Core Contracts and Artifact Delivery — Complete | Completed P13.9.1–P13.9.6 acceptance coverage (`POST /api/tasks/:id/reject` platform-operator enforcement, `mac-m5` vs deployable `macos_launchd` isolation), promoted all 9 P13.9 security/architecture/federation test suites into `SECURITY_TEST_FILES` (53 allowlisted files) | `npm run typecheck`, `npm run build`, `scripts/run-tests.test.mjs`, `npm run test:security` (53 files), full `npm test`, and `git diff --check` passed | Final three-edition multi-entry builds, dependency pruning, MCP tool-set slimming and Hub Dashboard Node Switcher intentionally belong to P17 |
| 2026-12-19 | P13.9 Agent Workflow Tenant ownership and REST/MCP ACL — Complete (subtask) | Persisted authenticated Gateway Tenant ownership on Agent Workflow records with backward-compatible SQLite migration; propagated Tenant ID verbatim to child task auditContext including explicit null for platform/legacy workflows; enforced owner-scoped Workflow REST and MCP list/detail/events/wait/resume/cancel with SQL-filtered listing and cross-Tenant/legacy-unowned not-found behavior; kept global Agent Registry platform-wide; corrected null-owner inheritance to prevent synthetic tenant derivation; executed via deterministic zero-model tooling on kdk-hub | `npm run typecheck`; focused dispatcher test 8 passed, 1 skipped, 0 failed; full `npm test`: 452 tests, 450 passed, 2 skipped, 0 failed; `npm run test:security`: 363 tests, 362 passed, 1 skipped, 0 failed; `git diff --check` passed | Browser token/session UX, Operations resource ownership, full three-edition matrix, Pro module migration and full P13.8/P13.9 gates remain open; P14 stays blocked |
| 2026-12-19 | P13.9 Operations Tenant ownership and REST/MCP ACL — Complete (subtask) | Added backward-compatible `tenant_id` migration to Operations Events, Incidents, Proposals and Runbook Executions; derive Task Event ownership from persisted Task audit context and operation audit ownership from the persisted Proposal; partition Incident deduplication by Tenant; preserve NULL for legacy/unprovable owners; scope Proposal and Runbook retention cleanup by owner; enforce Tenant-filtered MCP Incident/Proposal/evaluation/audit/Runbook-execution reads and Dashboard Incident GET list/detail, concealing cross-Tenant resources as not-found; keep all Operations state-changing controls and global diagnostics platform-only | `npm run typecheck`; `npm run build`; focused Operations tests: 26 passed, 0 failed; full `npm test` passed; `npm run test:security` passed; `git diff --check` passed | Browser token/session UX, full three-edition security matrix, Pro module migration and full P13.8/P13.9 gates remain open; P14 stays blocked |
| 2026-12-19 | P13.9 shared contracts and Artifact stream foundation — In progress | Added typed Lite/Standard/Pro EditionProfile and federation protocol range negotiation with legacy-v1 fallback; separated Role policy/inference projection; classified the 57-tool MCP inventory into core/workflow/ops and added runtime group coverage enforcement; enforced strict EditionProfile allowlists; added edition-aware Role policy/inference projection with configured backend/model resolution and Lite inference omission; exposed execution_policy and inference_binding additively in list_roles while retaining the legacy Role fields; verified a model-less Lite Worker joining a Pro Hub and completing a deterministic task; added the Pro module ownership facade and manifest while retaining legacy Agent/Workflow implementations as Core compatibility adapters; moved configured Backend factory construction to dispatcher/runtime.ts so Core no longer imports Backends; added short-lived HMAC download links, authenticated Worker Artifact endpoint, Hub streaming proxy and safe registered-file stream reader with SHA-256 verification before and during streaming; added OAuth client Tenant binding (private-by-default, explicit shared Tenant), legacy-principal Tenant derivation, HMAC-signed Hub-to-Worker principal assertions, Task/Artifact/Trace ACL and Tenant-filtered RunAssetRegistry; updated MCP inventory regression assertion | npm run typecheck, npm run build and full npm test passed (exit code 0); corrected source dependency scanner resolves TypeScript .js specifiers and verifies Core has no Backends/Pro reverse import and Backends has no Pro import; focused P13.9 suites passed including 8 MB bounded streaming, mid-stream mutation rejection, local and cross-node download, unauthenticated/invalid-signature rejection, cancellation/retry of an 8 MB relay, unavailable-Worker fail-closed behavior, Lite-to-Pro federation/task dispatch, same-Tenant OAuth sharing, cross-Tenant download/task/event/chunk/wait/cancel/Trace denial, Tenant-filtered local/remote assets and tasks, existing Remote Federation and Projects integration; git diff --check passed | P13.9 remains In progress: full Lite/Standard/Pro security/compatibility matrix and release build/pruning, routing new P14/P15 implementation into the Pro boundary, broader Role-layer adoption outside list_roles, and Tenant ownership for Project/Operations resources remain open; no deployment or service restart performed |
| 2026-12-19 | P13.9 Project and Operations Tenant containment — In progress | Added optional persisted Project tenant ownership with backward-compatible legacy YAML parsing; tenant-filtered Project list/get/require and tenant-checked create/attach/archive/update/delete/promote; prevented cross-Tenant project-ID collisions and exact/nested/symlink filesystem path aliases by comparing canonical local paths; enforced ownership when dispatch_task binds a project workspace; hid untenantized platform Operations metrics, retention, runbook, proposal and incident tools from tenant-scoped MCP clients and rejected direct calls while preserving tenant-scoped Assets and Trace APIs; updated legacy Operations integration fixtures to use an actual platform master identity | `npm test` completed successfully: 85 test files, 565 tests, 563 passed, 2 skipped, 0 failed; focused Operations/Project/MCP taxonomy suites, `npm run typecheck`, and `git diff --check` passed | Dashboard REST still lacks authenticated Tenant context and is treated as local/platform-only; do not expose it remotely before adding an authorization boundary. Full resource-level tenant ownership for Operations events/incidents/proposals/runbook execution/audit and corresponding REST surfaces remains open; platform-only MCP guard stays until implemented; full Lite/Standard/Pro matrix, Pro module migration and P13.8 prerequisite remain open; no deployment or service restart performed |
| 2026-12-19 | P13.9 Dashboard REST Gateway authentication — In progress | Added remote REST authentication using Gateway Bearer tokens when `allowRemote=true`; all `/api/*` calls fail closed without a valid token; platform-wide access is limited to master/explicit principals; Tenant principals are restricted to Projects and Assets routes that enforce registry-level ownership filters; Project list hides global path/config metadata; Project CRUD persists/validates the token Tenant and returns 404 on cross-Tenant access; Assets list/duplicates/verify receive the authenticated Tenant; global Operations, metrics, node and other untenantized REST resources require platform principal; read-only tokens cannot perform write methods; local loopback mode remains compatible | `npm test` passed: 85 test files, 566 tests, 564 passed, 2 skipped, 0 failed; build/typecheck/diff checks passed; focused Projects REST integration passed (5/5) and covers missing/invalid tokens, same/cross-Tenant Project CRUD, real cross-Tenant Asset visibility, Operations/global route denial, read-only writes and master access | Task/Workflow/Agent REST endpoints remain platform-only; remote browser Dashboard has no bearer-token acquisition/session UX yet, so remote REST clients must supply Authorization explicitly; Operations REST resource-level ownership remains open and global APIs stay platform-only; no deployment or service restart performed |
| 2026-12-19 | P13.9 Dashboard Task REST Tenant authorization — Complete | Added SQLite-level filtering of task lists by the authenticated Gateway Tenant persisted in audit_context_json; enforced exact task ownership for detail, events, stream, diff, artifact chunk/download and owner-only cancellation; concealed cross-Tenant and legacy-unowned task IDs as not-found; added path+HTTP-method allowlisting so review/approve/reject, global Trace/SSE and Operations remain platform-only | `npm run typecheck`, `npm run build`, focused Projects/Task REST integration tests (6/6), and `git diff --check` passed; full `npm test` passed with 85 TAP summaries (84 compiled unit/integration files plus runner regression), 567 tests, 565 passed, 2 skipped, 0 failed (exit code 0) | Workflow/Agent REST Tenant ACL, browser token/session UX and resource-level Operations Tenant ownership remain open; no deployment or service restart performed |
| 2026-12-19 | Multi-edition roadmap integration — Proposed | Added P13.9 as the second mandatory P14 prerequisite; added P17 KDK Editions and Hub Control Plane after P16; renumbered Workflow Catalog and governance to P18/P19; updated dependency order, architecture decisions and progress tracking | Documentation-only structure checks passed; top-level sections are continuous; P13.8/P13.9 gates and phase order verified; git diff --check passed; no code tests or service operations run | All new P13.9/P17 work remains Proposed / Not started |
| 2026-12-19 | P13.4.7 Dashboard Metrics view — Complete | Added an independent bilingual Metrics view showing explicit local-node scope, bounded latest 500 samples, sample/series totals, fresh/stale/unknown-TTL counts, metric filtering, a lightweight SVG trend for one subject series and a recent sample table; renders sample fields via safe DOM text/SVG APIs | `npm run build` and `npm run typecheck` passed; Web integration passed including dashboard inline JavaScript syntax and latest-sample API coverage; full `npm test` passed (389 aggregated cases: 387 passed, 0 failed, 2 skipped); `git diff --check` passed | Federated metric aggregation and deep historical query/export UX remain open |
| 2026-12-19 | P13.4.6 local metric query APIs (Web and MCP) — Complete | Added Web `GET /api/metrics/definitions` and `GET /api/metrics`, plus read-only MCP `get_metric_definitions` and `list_metric_samples`; strict allowlisted filters, ISO time range, ID cursor and 1–500 page limits; all sample responses declare `scope=local_node` and `node_id` rather than implying Fleet-wide coverage | `npm run build` and `npm run typecheck` passed; focused metrics, Web API and MCP registry suites passed (15 tests); full `npm test` passed (389 aggregated cases: 387 passed, 0 failed, 2 skipped); `git diff --check` passed | Federated metric aggregation/coverage and Dashboard panels remain open for subsequent tasks |
| 2026-12-19 | P13.4.5 direct Tool, Backend and Artifact execution metrics — Complete | Added Tool invocation counts and measured durations for workspace/MCP tools with opaque stable Tool IDs; recorded direct GenericAgent `chatCompletion()` Backend request counts and wall-clock latency including failed attempts (not health-check latency); recorded Artifact write counts and persisted sizes with opaque Artifact IDs; source/context are explicit and samples contain no tool arguments/output or artifact contents | `npm run build` and `npm run typecheck` passed; focused metrics, StateStore and PI fallback suites passed; full `npm test` passed (388 aggregated cases: 386 passed, 0 failed, 2 skipped); `git diff --check` passed | Metrics query APIs, Dashboard consumption and equivalent Backend producers in other adapters remain open |
| 2026-12-19 | P13.4.4 node resource and scheduler queue metric producers — Complete | Projects local NodeResourceProfile CPU/memory/disk measurements and scheduler queue depth/limits/model-tool depth/active slots into samples when getStatus gathers a fresh snapshot; preserves source, component confidence and 30-second freshness TTL; derives load-per-core and used percentages explicitly; unavailable/null/GPU-runtime values are omitted; telemetry writes are best-effort | `npm run build` and `npm run typecheck` passed; focused metrics and PI fallback integration suites passed (12 tests); full `npm test` passed (388 aggregated cases: 386 passed, 0 failed, 2 skipped); `git diff --check` passed | Direct artifact/tool/backend execution samples and metric query APIs/Dashboard remain open |
| 2026-12-19 | P13.4.3 direct task and workflow metric producer projection — Complete | Projects legacy TaskMetrics on task transitions into bounded samples for timing, turn/tool/model calls and reported token/latency usage; preserves Dispatcher vs Worker-adapter provenance and aggregate model-call attribution; emits Agent and Workflow-node execution metrics only from trusted audit context; omits zero-initialized unknown usage and never guesses individual Tool/Backend subjects; sample writes are best-effort and cannot reverse a committed task outcome | `npm run build` and `npm run typecheck` passed; focused metrics and StateStore suites passed; full `npm test` passed (387 aggregated cases: 385 passed, 0 failed, 2 skipped); `git diff --check` passed | Direct node/queue/worker/individual Tool/Backend/artifact producer snapshots and metric query APIs/Dashboard remain for following tasks |
| 2026-12-19 | P13.4.2 bounded metric sample storage and retention — Complete | Added SQLite sample storage with metric/subject/time indexes and count-maintenance triggers; configurable 30-day retention, 100,000 global sample cap and 60-second gauge coalescing interval; bounded ID-cursor listing; gauges coalesce to latest sample per series bucket while counters retain individual observations; startup/write pruning and expired-input rejection | `npm run build` and `npm run typecheck` passed; focused StateStore and lifecycle manager/policy/fleet suites passed; full `npm test` passed (384 aggregated cases: 382 passed, 0 failed, 2 skipped); `git diff --check` passed | Producer conversion, metric query API and Dashboard integration remain open |
| 2026-12-19 | P13.4.1 versioned metric sample contract and unit registry — Complete | Added `MetricSampleV1`, ten subject dimensions, stable metric definitions with explicit kind/unit/aggregation, source/confidence/attribution/freshness semantics and strict allowlist validation; retained legacy TaskMetrics, InferenceUsage and node snapshot schemas unchanged | `npm run build` and `npm run typecheck` passed; focused metrics unit tests passed (6/6); full `npm test` passed (381 aggregated cases: 379 passed, 0 failed, 2 skipped); `git diff --check` passed | Producer conversion, bounded storage/retention, Web APIs and Dashboard consumption remain for subsequent P13.4 tasks |
| 2026-12-19 | P13.3.8 abrupt process-crash trace recovery — Complete (writer-process SIGKILL) | Added an isolated temporary SQLite WAL writer process that commits task/trace/artifact metadata and is terminated with SIGKILL without closing StateStore; verified remaining WAL recovery, task state, trace-run metadata, single/nonduplicated event evidence and Artifact bytes/checksum after reopen | `npm run typecheck` and `npm run build` passed; focused StateStore integration passed; full `npm test` passed (375 aggregated cases: 373 passed, 0 failed, 2 skipped); `git diff --check` passed | Host power-loss/storage-controller cache/filesystem corruption durability is not validated; synchronous=NORMAL semantics remain the explicit boundary |
| 2026-12-19 | P13.3.7 structured and free-text audit redaction suffix coverage — Complete | Extended structured JSON and free-text redaction for compound/suffixed credentials including service secrets, OAuth tokens, API-key values, password hashes, connection strings and JWTs, while preserving benign `prompt_tokens`/`token_count` metrics; verified direct helper and persisted event paths | `npm run build` and `npm run typecheck` passed; focused secret-hygiene and StateStore suites passed; full `npm test` passed (374 aggregated cases: 372 passed, 0 failed, 2 skipped); `git diff --check` passed | Power-loss/filesystem fault injection beyond process close/reopen remains open |
| 2026-12-19 | P13.3.6 federated trace timeline aggregation — Complete | Added authenticated fanout to enabled peers, local-only peer queries to prevent recursive mesh calls, deterministic k-way event merge preserving per-node cursor prefixes, opaque topology-bound vector cursors, node-qualified run/event IDs and explicit partial-coverage reporting for offline/invalid/unsupported peers; verified two-node pagination and recovery after one peer outage | `npm run build` and `npm run typecheck` passed; focused remote-federation, Web, StateStore and role-groups suites passed; full `npm test` passed (372 aggregated cases: 370 passed, 0 failed, 2 skipped); `git diff --check` passed | Power-loss/filesystem fault injection and broader secret/payload redaction remain open |
| 2026-12-19 | P13.3.5 restart-safe trace timeline persistence — Complete (process close/reopen) | Added regression coverage proving indexed run hierarchy, event IDs/order, cursor continuation and per-run JSONL mirror counts remain stable after closing and reopening the same SQLite store | `npm run build` and `npm run typecheck` passed; focused StateStore suite passed; full `npm test` passed (372 aggregated cases: 370 passed, 0 failed, 2 skipped); `git diff --check` passed | Power-loss/filesystem fault injection and federated multi-node recovery remain open |
| 2026-12-19 | P13.3.4 tool and artifact trace evidence hardening — Complete | Adapter-originated tool events retain immutable task trace context; successful artifact writes now emit metadata-only `artifact_written` events with worker attribution, checksum and size; artifact content stays out of the event journal and existing on-disk redaction remains in force | `npm run build` and `npm run typecheck` passed; focused StateStore, Dispatcher and RunAssetRegistry tests passed; full `npm test` passed (371 aggregated cases: 369 passed, 0 failed, 2 skipped); `git diff --check` passed | Federated artifact lineage, restart-safe trace guarantees and broader payload-redaction review remain open |
| 2026-12-19 | P13.3.3 parent/child Agent and Workflow trace timeline — Complete (local node scope) | Added indexed, bounded task-run metadata lookup from trusted audit context; exposed parent-run, Agent, Workflow and Workflow-node relationships plus cursor-paginated events through Web `GET /api/traces/:traceId/timeline` and MCP `get_trace_timeline`; task prompts/request bodies/results are not selected or returned | `npm run build` and `npm run typecheck` passed; focused StateStore, role-groups and Web suites passed; full `npm test` passed (370 aggregated cases: 368 passed, 0 failed, 2 skipped); `git diff --check` passed | Cross-node hierarchy stitching remains open alongside broader P13.3 federated trace and end-to-end guarantees |
| 2026-12-19 | P13.3.2 trace-indexed cross-run event retrieval — Complete (local node scope) | Added an idempotent SQLite expression index on `audit_context.traceId`, bounded globally ordered cursor retrieval across local run IDs, `run_id` event attribution, MCP `get_trace_events`, and explicit exclusion of legacy events without trace identity; retained existing per-run event API unchanged | `npm run typecheck` passed; `npm run build` passed; focused StateStore and role-groups suites passed; full `npm test` passed (369 aggregated cases: 367 passed, 0 failed, 2 skipped); `git diff --check` passed | Federated cross-node aggregation/global cursors, parent-child timeline views, tool/artifact propagation, restart-safe timeline guarantees and broader redaction remain open |
| 2026-12-18 | Roadmap creation | Consolidated unfinished P10.1/P12.2–P12.6 work and proposed P14–P18 Agent + Workflow roadmap on v0.4.7 baseline | Read-only source and roadmap inspection; no code tests run because no implementation changed | Reconcile development nodes; review untracked P12 patch; P10.1 platform blockers remain |
| 2026-12-18 | Heterogeneous-node Workflow design | Added portable, pool-restricted and node-restricted scopes; single-node/per-stage/multi-node placement; hard requirements versus soft preferences; compatibility preflight, per-stage scheduling, in-scope failover, cross-node artifact transfer and video Workflow node profiles | Read-only structure and content verification; no source code or tests changed | Runtime schema, scheduler integration and node capability evidence are future P15 implementation work |
| 2026-12-18 | Node Capability Schema planning | Added P13.7 as a shared, versioned capability/evidence model for Agent routing, Workflow placement and fleet scheduling; separated static claims from dynamic telemetry and capability from authorization | Read-only document inspection; no code implementation or tests run | Cross-node capability schema, probes and scheduler integration remain future implementation work |
| 2026-12-18 | Roadmap consolidation and obsolete-plan cleanup | Carried forward all unfinished P10.1/P12.2–P12.6 tasks and summarized completed P8/P9/P10.2–P10.6/P11/P12.1 baseline; removed the superseded root roadmap; updated bilingual documentation navigation to the single canonical plan | Main-tree plan search and reference checks passed; `git diff --check` passed; docs-only change, no code tests run | An isolated detached review worktree and the untracked P12 review patch retain their own historical snapshot/reference and were intentionally preserved |
| 2026-12-18 | P13.1 user-directed deferral | Paused all cross-platform sandbox work because no Windows test environment is available; retained P13.1 as incomplete with Linux service-account, inference-broker/egress, path-boundary and Windows validation issues still open; designated `kdk-hub` as the only development worktree | Repository/node baseline and P13.1 deferral recorded; no sandbox implementation or privilege change performed | Reopen P13.1 when a real Windows test node is available; do not broaden autonomous execution privileges while deferred |
| 2026-12-18 | P13.2 log lifecycle — Complete | Bounded worker-log ring segments and event JSONL mirror archives; gzip with size-cap-safe plain fallback; retained SQLite as canonical event journal; moved CLI/Web event readers to cursor-based SQLite reads and fd-based worker-log tailing to handle replacement races; added log-class inventory and dry-run reporting, orphan/partial/unreadable handling and audit-store protection | `npm run typecheck` passed; focused log-manager, LifecycleManager and StateStore suites passed; `npm test` passed after final source hardening (368 aggregated test cases: 366 passed, 0 failed, 2 skipped); `git diff --check` passed | Windows mandatory file-lock/rename behavior remains unverified due to missing Windows test environment; no lifecycle quarantine or purge was executed |
| 2026-12-19 | P13.3.1 canonical trace context and federation propagation — Complete | Added distinct stable traceId and per-request correlationId semantics, Agent ID normalization, child-task trace inheritance, diagnostic-only federation headers for trace/parent/workflow/Agent context, and authenticated remote ingestion; added Hub-to-Worker assertions for task and event audit context and updated strict local audit-context fixtures | `npm run typecheck` and `npm run build` passed; remote-federation integration passed (7/7); dispatcher integration passed (8 passed, 1 platform skip); full `npm test` passed (368 aggregated cases: 366 passed, 0 failed, 2 skipped); `git diff --check` passed | P13.3 remains open for trace-indexed multi-run queries, timeline views, complete tool/artifact propagation, restart-safe trace assembly and payload redaction |

---

## 15. Reference documents and implementation entry points

- Historical Phase 0 calibration baseline: `docs/archive/PHASE0_BASELINE.md`
- Development and release procedures: `docs/dev/development.md`, `docs/dev/development.zh-CN.md`
- Architecture & Dev Index: `docs/dev/architecture.md`, `docs/dev/README.md`
- Bug & Fix Tracker: `docs/dev/bug-tracker.md`
- Existing node resource profile, health and federation foundations: `dispatcher/core/resource-profile.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/scheduler.ts`
- Agent registry, runtime and capabilities: `docs/dev/agent-runtime-and-registry.md`
- Workflow platform design: `docs/dev/workflow-platform-design.md`
- Agent skill guidance: `docs/integrations/AGENT_SKILL.md`
- Observability, assets and lifecycle: `docs/dev/observability-assets-and-lifecycle.md`
- Agent Registry: `dispatcher/core/agent-registry.ts`
- Capability profile: `dispatcher/core/agent-capability-profile.ts`
- Agent routing: `dispatcher/core/agent-routing.ts`
- Workflow graph/schema: `dispatcher/core/agent-workflow.ts`
- Agent quality metrics: `dispatcher/core/agent-quality-metrics.ts`
- Generic Agent tool loop: `dispatcher/adapters/generic-agent.ts`
- Web APIs: `dispatcher/web/server.ts`
- MCP tools: `dispatcher/core/mcp-server.ts`

> This roadmap is a planning document, not evidence that any new item has been implemented. Each item becomes complete only after its acceptance criteria and verification requirements are met.
