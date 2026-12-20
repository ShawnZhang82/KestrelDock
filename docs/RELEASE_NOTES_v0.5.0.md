# KestrelDock v0.5.0 — Agent Execution Fabric, Workflow Platform, User Model Backends & Hub Fleet Control Plane

This major feature release consolidates KestrelDock's **P13.8–P15**, **Personal & Small-Team Simplification**, **P17.5/P17.6 Hub Control Plane & Mixed-Edition CI**, **P19 Track A Stability & Operations**, and **User-Level Model Backends & Cloud API Keys UI** milestones into a single, fully verified release baseline.

## Highlights

### 1. User-Level Model Backends, Cloud Role Policy & Dashboard API Keys UI
- Persistent `~/.kestreldock/backends.yaml` (`0600` permissions, atomic write, secret-registered redaction) supporting OpenAI-compatible cloud and local endpoints (`openai_compat`, `omlx_openai`, `llamacpp_openai`, `vllm_openai`, `sglang_openai`).
- Strict `http://` / `https://` `base_url` and relative `health_check` validation, `api_key_env` / `${ENV}` reference resolution, and opt-in `allow_cloud_for_builtin_roles` + per-role `role_policy_overrides` (preserving `vision_inspect` as `local_only` by default).
- Bilingual Dashboard **Models & API Keys** view with provider presets, masked secret display, `clear_api_key` support, live connection testing, capability slot bindings, and zero-restart hot reload (platform-operator-only when `allowRemote=true`).

### 2. P14 Agent Execution Fabric & P15 Workflow Platform Core
- **P14.1–P14.6**: Frozen `TaskContractV1`, hard turn/tool/token/wall-time/output-byte budgets, SQLite checkpoints and replay guards, constrained local planning and Dispatcher-mediated child delegation, tenant-isolated context assembly with SHA-256 `artifact_ref` lineage, mandatory deterministic verification and 8-category failure recovery, plus bilingual Agent Operations & Observability UI.
- **P15.1–P15.6**: Typed Workflow definitions and placement resolver, immutable SemVer workflow catalog & run snapshots, bounded stage failover, artifact lineage catalog & retention evaluation, deterministic quality gates, and REST/MCP/CLI workflow controls.

### 3. P17.5 Hub Star-Topology Node Switcher, P19 Fleet Ops & P17.6 Mixed-Edition CI
- Hub Dashboard **Node Switcher** (`#hubNodeSwitcher` + `#hubNodeContextBanner`) backed by `GET /api/fleet/context?node_id=...` and `GET /api/fleet/verify`, explicitly stating `node_selection_does_not_change_authorization`.
- One-command fleet inspection and rollout planning via `kdk fleet status|verify|sync` (excluding `mac-m5` / `purpose: development` nodes by default).
- P17.6 `mixed-edition-matrix` CI job covering `lite`, `standard`, and `pro` editions.

### 4. P19 Track A Runtime Hygiene, Failover Circuit Breaker & Online Backup/Restore
- Automated stale sandbox temp-dir & orphan worktree cleanup (`kdk hygiene`, `GET /api/hygiene`, startup sweep) and Hub/Worker process memory telemetry (`node.process.rss_bytes`, `node.process.heap_used_bytes`).
- Per-node federation circuit breaker (`closed` / `open` / `half_open`, exponential cooldown `5s -> 60s`) preserving `data_policy: 'local_only'` and `trust_zone` boundaries, verified with concurrent soak and abrupt `SIGKILL` SQLite WAL + P15 workflow crash-recovery tests.
- SHA-256-verified online SQLite (`VACUUM INTO`) + YAML configuration backup/verify/restore (`kdk backup create|verify|restore`, supporting `--out`/`--output`, `--exclude-secrets`, `--dry-run`, `.pre-restore-*.bak` safety copies, and `backends.yaml` protection).

### 5. Personal & Small-Team Ergonomics (P0–P2) & P13.8/P13.9 Foundations
- Default `trust_mode: personal` with opt-in `trust_mode: team` multi-tenant isolation, configurable Shell policy (destructive denylist preserved), runtime `modules.*` feature toggles, MCP tool-group filtering (`core` / `workflow` / `ops`), lightweight `tool_runner` fast-path, direct `set_role_concurrency`, and in-place `upsert_agent` with `.bak` rollback.
- P13.8 Generic Node Deployment Platform (`linux_systemd`, `macos_launchd`, `container_runtime`, atomic commit-verified rollouts with automatic rollback) and P13.9 strict Core / Backends / Pro module boundaries & authenticated artifact streaming.

## Validation

- TypeScript typecheck (`npm run typecheck`): passed.
- Build (`npm run build`): passed.
- Deployment script tests (`npm run deploy:test`): 55 passed, 0 failed.
- Hermetic runner regression (`npm run test:runner`): 12 passed, 0 failed (including `KESTRELDOCK_BACKENDS_FILE` isolation).
- Security regression gate (`node scripts/run-tests.mjs --security`): 75 allowlisted files, 488 tests — 487 passed, 1 skipped (macOS-only), 0 failed.
- Full test suite (`node scripts/run-tests.mjs`): 111 files, 692 tests — 690 passed, 2 skipped (macOS-only & `KESTRELDOCK_LIVE=1`), 0 failed.
- `npm pack --dry-run` and `git diff --check`: passed.

## Known Limitations
- **P10.1 / P13.1 Sandbox Standardization**: Windows native runtime validation remains deferred until a Windows test host is available; Linux Bubblewrap unprivileged user-namespace creation remains environment-dependent and fails closed safely.
- **P17.2–P17.3 Static Three-Package Builds** and **P19 Track B Enterprise Multi-Tenant Governance** remain deferred (runtime `modules.*` toggles and `trust_mode: team` cover current personal/small-team needs).
