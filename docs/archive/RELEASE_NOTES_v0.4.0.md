# KestrelDock v0.4.0 — Multi-Agent Workflows and Agent Governance

This feature release advances KestrelDock from single-task Agent routing toward durable multi-Agent orchestration and versioned Agent operations.

## Highlights

### Multi-Agent DAG workflows (P11.4)

- Bounded DAG specifications: 1–32 nodes, at most 128 dependency edges and 1–8 concurrent children.
- Strict dependency validation, deterministic topological scheduling, `stop` / `continue` failure policies and bounded dependency-result handoff.
- SQLite workflow state and append-only events, plus Web and MCP create/list/get/wait/resume/cancel controls.
- Restart recovery is fail-closed: interrupted workflows require explicit resume; uncertain dispatch outcomes are not automatically replayed.

### Agent quality metrics (P11.5)

- Evidence-based cohorts by Agent ID/version, canonical Role, and caller-declared difficulty.
- Success/failure, latency, retry, token and model/tool-call usage; small samples suppress rates and quantiles.
- Test-run pass rate is restricted to validated structured `coding/tester` results. Patch approvals are labelled separately.
- No unsupported ranking or fabricated cost: USD cost and per-task CPU/GPU/memory remain explicitly unavailable. Reports are scoped to the local Hub task store.

### Agent release versioning and staged rollout (P11.6)

- Backward-compatible V1 Agent registry reads with lazy V2 migration and immutable SemVer releases.
- Active version is independent from staged percentage/allowlist rollout; dispatch supports explicit release pinning.
- Server-generated rollout salt and trusted initiator identity; callers cannot override rollout secrets.
- Dispatch-time version snapshots, auditable activation/rollback/deprecation, and historical-version capability profiles.
- Web and MCP release-management APIs with a local SQLite audit journal.

### Sandbox and runtime hardening (P10.1, partial)

- Shared path validation and sandbox temp-directory cleanup across Linux Bubblewrap, macOS Seatbelt and Docker.
- Explicit network-boundary metadata and Linux no-network profiles using network namespaces.
- Docker isolation and macOS Seatbelt read-only isolation have runtime validation evidence.

## Validation

- TypeScript typecheck: passed.
- Build: passed.
- Focused release integration set: 65 tests, 64 passed, 1 skipped, 0 failed.
- Security regression gate: 34 allowlisted files, 225 tests, 224 passed, 1 skipped, 0 failed.
- Full test suite: 326 tests, 324 passed, 2 skipped, 0 failed.
- `git diff --check`: passed.

Skipped tests are expected for this Linux validation environment: macOS Seatbelt isolation runs only on Darwin; the live oMLX/Pi smoke requires explicit `KESTRELDOCK_LIVE=1` opt-in.

## Known limitations

P10.1 remains partially open. The KDK `ubuntu` service account cannot create the required unprivileged user namespace in the current outer container (`uid_map` write is denied); `LinuxBwrapSandboxProvider.isAvailable()` correctly fails closed. This release does not run KestrelDock as root or grant Docker socket privileges.

The Linux `readonly_local_only` profile currently reports `host_network`; a constrained local-inference broker is still pending before it can claim loopback-only egress. Windows native runtime validation is also pending. These limitations are not represented as completed sandbox guarantees.

Agent quality reports currently expose token/call usage rather than USD estimates because no provider rate card is configured. Per-task CPU/GPU/peak-memory attribution is not available from node-level resource profiles.
