# P44 Dedicated Fleet Ops Agent & Exclusive Workflows Design

- **Date:** 2026-12-28
- **Status:** Approved by operator ("确认", 2026-12-28). Ready for implementation planning (`superpowers:writing-plans`).
- **Roadmap anchor:** `docs/dev/roadmap.md` §11z (`P44`).
- **Goal:** Provide a dedicated, Hub-authoritative Fleet Operations Agent (`ops-assistant`) selectable alongside `general-assistant` in daily chat, backed by deterministic native tools (no guessed shell commands), persistent ops memory, and five exclusive published workflows covering continuous zero-token-preflight patrol, Hub control-plane/cache guarding, single-node diagnosis & controlled remediation, release-rollout supervision, and quarantine-safe system file hygiene.

## 1. Operator-Decided Boundaries vs. Engineering Defaults

### Decided by the operator (binding)
1. **Separate from `general-assistant`.** Do NOT add built-in Hub read-only tools or Hub-specific tool instructions to `general-assistant` for now. Ops capabilities belong to a dedicated Ops Agent and its workflows.
2. **Autonomy boundary for Phase 1: read-only runs automatically; whitelist low-risk actions run autonomously; everything else requires human approval.**
   - Read-only patrols, probes, diagnostics and recommendations never pause for approval.
   - Whitelisted low-risk remediation executes without per-item confirmation when policy checks pass (fail-closed for anything not in whitelist).
   - Non-whitelisted, over-budget, over-limit, or circuit-broken writes pause at Workflow `approval` nodes for human decision.
3. **Managed VPS service auto-restart IS enabled by default in the whitelist**, subject to strict anomaly conditions:
   - Only managed VPS nodes (`managed: true`, non-development purpose); **never** Hub (`kdk-hub` / configured hub node id) and **never** non-managed/protected nodes (`mac-m5`, any `managed: false` or `purpose: 'development'` or `deploy_enabled: false` target).
   - Trigger condition (re-verified by code at execution time, never trusted from LLM text): ≥3 consecutive failed health/federation probes spanning ≥180 seconds (offline threshold `min_offline_seconds: 180`).
   - Rate limits: 45-minute per-node cooldown, maximum 2 auto-restarts per node per rolling 24h.

### Engineering choices and defaults proposed by this design (builder defaults unless operator changes them)
- **Tool architecture — Approach A (native controlled tools)**, chosen over Approach B (self-connecting to KDK's own MCP via `mcp_servers.yaml`) and Approach C (`delegate_subtask` → `tool_runner` shell). Reason: `generic_agent` (`generic-agent.ts:412`) natively mounts only workspace file tools, external MCP pool tools, and collaboration tools (`delegate_subtask`, `invoke_workflow`, `get_workflow_run`); it does NOT mount KDK's internal MCP tools. Shell delegation caused hallucinated `kdk hub ...` subcommands and false success on exit code 0. Self-MCP couples local troubleshooting to network/token plumbing and lacks exact per-action tightening. Native tools run in-process, take typed JSON parameters, and never put tokens or arbitrary shell in model context.
- **Chat Agent tools are read-only + workflow invocation only.** The LLM in `ops-assistant` never calls write tools directly. All remediation runs inside published workflows through deterministic `worker_tool` stages, so human approval always happens at existing Workflow `approval` nodes (already surfaced in Dashboard Inbox and inline chat workflow cards — zero new approval UI protocol needed).
- **Unified autonomy policy gate inside workflows.** Every write `worker_tool` stage is preceded by a deterministic policy-evaluation stage + `condition` branch (`auto` vs `require_approval`) feeding the same execution stage. Toggling whitelist config never requires editing workflow DAGs.
- **Budget & circuit-breaker defaults:**
  - Circuit breaker per action kind: 2 consecutive failed executions (execution error OR failed post-action verification) within 60 minutes opens circuit for 60 minutes for that action kind; while open, all actions of that kind require approval. Persisted in SQLite so restarts do not clear it.
  - Cleanup caps per run: `hygiene_temp_cleanup` ≤ 50 items and ≤ 5 GiB per execution (over cap → `require_approval`); `retention_quarantine_apply` ≤ 5 GiB per execution and never shortens configured retention days (over cap → `require_approval`).
  - Auto-resolve of incidents only after 2 consecutive healthy probes confirm recovery; no auto-ack of unverified alerts.
  - `release_rollout`, `hub_service_restart`, and `set_role_concurrency_limit` are **hard-floored to `require_approval`** (config can never set them to `auto`).

## 2. Goals / Non-Goals / Anti-Goals

### Goals
- `ops-assistant` appears in the daily chat assistant selector (`chat_exposure: 'assistant'`) alongside `general-assistant`, never becomes default assistant, is editable/resettable via system overlay like `general-assistant`, and cannot be hard-deleted.
- Authoritative fleet answers come from Hub (`kdk-hub`), never from an empty local `nodes.yaml` on `mac-m5`, and never by mirroring Hub peers into a non-Hub node's `nodes.yaml` (which would make Hub a local task placement candidate and mislabel topology).
- Zero-token preflight gates high-frequency patrols so >95% of healthy intervals consume no LLM tokens.
- All remediation tools are deterministic in-process TypeScript `tool_worker` tools with closed parameter schemas and closed action enums; LLMs choose *which* workflow/action kind, never shell strings or hostnames outside registered IDs.
- Every autonomous action has precheck evidence, policy decision record, post-action verification, and auditable ledger entry.

### Non-goals (Phase 1)
- No auto-rollout background scheduler (`P26.7` live polling remains opt-in/deferred); upgrades run only when triggered via chat workflow or manual run and pass approval gates.
- No arbitrary `shell_exec`, `ssh`, `sudo`, firewall, SSH key, or systemd unit edits exposed to the Ops Agent.
- No physical `retention purge` or permanent session/file deletion in any Ops Agent workflow. File cleanup is quarantine-first and recoverable.
- No full auto-tuning of model backends or custom tool creation at runtime.

### Anti-goals (must never happen)
- Adding `kdk-hub` to a non-Hub node's `nodes.yaml` to make local `kdk fleet verify` work.
- Auto-restarting `mac-m5`, Hub, or any `managed: false` / `purpose: 'development'` node from the autonomous whitelist.
- Treating a probe script/tool failure (`ok: false` or non-succeeded task) as a reason to silently swallow a real outage — see preflight contract in §7.1.
- Loopback probing chains: Hub federation probes only hit `/federation/info` (`node-federation.ts:1611`), which never triggers a peer's fleet verify; native Ops tools on Hub must query local services directly rather than calling back into Hub's own HTTP `/api` endpoints over loopback.

## 3. Architecture & Runtime Topology

### 3.1 Where the Agent runs and where data comes from
- `ops-assistant` binds base Role `ops/operator` (`generic_agent`). Chat turns and workflow `agent` stages execute on the local node where the conversation/workflow runs (`target_node: 'local'`, typically `mac-m5`), because `ops` reasoning is read-heavy and local Mac has strong models.
- Read tools resolve data via an injected `OpsRuntimeContext`:
  - **Local-direct mode:** active when the runtime node IS the configured Hub (matches Hub's `localNodeId` or Hub role config). Calls `nodeFederation`, `stateStore`, `getDiagnosticBundle`, `previewReleaseUpgrade`, etc. directly in-process.
  - **Hub-client mode:** active on non-Hub nodes (e.g. `mac-m5`). Calls Hub's `8790` Streamable HTTP MCP endpoint (`http://100.104.252.87:8790/mcp`) with tools `list_nodes`, plus read-only fleet health when available, using a dedicated Hub client config file. Does not touch `nodes.yaml`.
- **Hub client configuration (`~/.kestreldock/ops-hub.yaml`, chmod `0600`):**
  ```yaml
  version: 1
  hub_url: http://100.104.252.87:8790   # must pass assertSafeNodeUrl / Tailscale or https rules (reuse node-federation URL safety rules)
  token_env: KDK_HUB_TOKEN             # preferred: environment variable name holding Hub Bearer token
  token_file: ~/.kestreldock/secrets/hub-token  # alternative file reference (0600); never both required, token_env wins
  hub_node_id: kdk-hub                 # expected node_id; verified against Hub /federation/info on handshake (fail-closed if mismatch)
  ```
  - Why a separate file from `nodes.yaml`: `nodes.yaml` entries become local execution placement targets. `ops-hub.yaml` is strictly a query/control target descriptor and is never read by `NodeFederationManager.listNodes()` or task placement.
  - Why `token_env`/`token_file` reference instead of literal token string: avoids secret material appearing in config backups, Dashboard JSON payloads, or logs. Dashboard writes/updates secret via a masked write-only field into the `0600` `token_file` (never returns secret back in API responses; only `has_token: boolean`).
  - Connection verification: on setup/test, client calls `GET <hub_url>/federation/info` (Bearer token + `X-KestrelDock-Via: <localNodeId>`, `X-KestrelDock-Hop: 1`) and authenticated MCP `initialize` + `tools/call list_nodes`. Handshake must return `node_id === hub_node_id` and compatible federation protocol, otherwise fails closed.
  - If `ops-hub.yaml` is absent on a non-Hub node: read-only local diagnostic tools still work for local node health, but `ops_fleet_overview` returns structured `error: { code: 'hub_not_configured', ... }` with setup guidance instead of returning local-only data pretending to be the whole fleet.

### 3.2 Why native `tool_worker` TS tools are used for preflight and workflow `worker_tool` stages
Verified code facts that constrain the design:
- Workflow `worker_tool` stages always dispatch `role: 'general/tool_runner'` (`workflow-coordinator.ts:3792`) with `inputs.tool = node.toolName` and `inputs.tool_args = dispatchToolArgs`.
- Schedule preflight also always dispatches `role: 'general/tool_runner'` with `target_node: 'local'` (`agent-scheduler.ts:599-610`).
- `general/tool_runner` (`roles/general/tool_runner/role.yaml`) has `permission_tier: execute` and `sandbox_profile: worktree_rw_no_net` (child subprocesses have no network). However, built-in TS deterministic tools in `tool-worker.ts` run **in-process** via `runDeterministicTool` (before/without child process sandbox) and already receive injected hooks (`deploymentAuthorization`, `stateStore`) built in `task-execution-engine.ts:2204`.
- Consequences:
  1. Every Ops deterministic tool MUST be registered in:
     - `DETERMINISTIC_TOOL_PERMISSIONS` (`dispatcher/core/policy.ts`) with required tier `'read'` for read/preflight tools and `'execute'` for remediation tools (`'deploy'` would be rejected because `general/tool_runner` grant is only `'execute'`). Deployment/node-protection enforcement therefore lives explicitly inside each remediation tool and in workflow policy/condition gates and inside each tool, not via tier name.
     - `roles/general/tool_runner/role.yaml` `tools` array (required so role tool allowlist admission passes).
     - `runDeterministicTool` switch (`dispatcher/adapters/tool-worker.ts`).
  2. Thread an `opsRuntime` context object through `ToolExecutionContext` (`dispatcher/core/types.ts`), `task-execution-engine.ts` (constructed next to `deploymentAuthorization` at ~line 2204), `tool-worker.ts` (`ctx.opsRuntime` → `runDeterministicTool` options → tool implementation). Never instantiate a second `KestrelDockDispatcher` inside a tool (avoids SQLite locks, pid-file races, and past BUG-046 class issues).
  3. Ops `worker_tool` workflow stages pin local placement (`isLocal` true — no remote `nodeId` binding on these nodes), because `ops-hub.yaml` credentials and `opsRuntime` hooks belong to the control-plane node executing the workflow.

## 4. Role and Built-in Agent Definition

### 4.1 Role group and new base Role
- `roles/ops/group.yaml`: set `enabled: true`. Keep `default_adapter` field accurate (`generic_agent` as group default or per-role explicit adapters; `deployer` keeps explicit `adapter: tool_worker`).
- Update `roles/ops/deployer/SOUL.md` outdated lines claiming it only manages 4 legacy VPS and never touches Hub/`mac-m5`: replace with accurate statement that target eligibility is enforced by `DeploymentProfileStore` + `assertDeploymentTargetsEligibleV1` (`deploy_enabled`, online probe, owner scope), and protected/dev nodes are excluded by configuration rather than hardcoded VPS names. Keep its `tool_worker` adapter and 4 fixed tools unchanged.
- New `roles/ops/operator/role.yaml`:
  - `name: operator`, `enabled: true`, `adapter: generic_agent`, `capability: general_research`, `data_policy: local_only` (base ceiling default; operator can bind a stronger model in Dashboard subject to `resolveEffectiveAgentRuntime` and effective data-policy rules — builder must use the exact same resolution path as `general-assistant`, not custom bypass).
  - `tools: [read, ls, find, grep]` (workspace inspection only; **no `write`/`edit`**).
  - `sandbox_profile: readonly_local_only`, `write_access: artifacts_only`, `permission_tier: read`, `idempotent: true`, `max_retries: 1`, `timeout_seconds: 600`, `max_turns: 20`, `skill_mode: explicit_only`, `skills: []`, `result_schema: schemas/generic-report.json` (chat turns already bypass role result-schema extraction for independent/system chat like `general-assistant` — verify `b8dfcd5` path covers `ops-assistant` or scope that check to `chat_exposure === 'assistant'` so natural Markdown chat never triggers schema-extractor failures).
  - `roles/ops/operator/SOUL.md`: Chinese/English concise ops SOP — ground every claim in tool evidence; distinguish local-node view from Hub-authoritative view; never invent CLI subcommands or shell commands; diagnose read-only first via tools; for remediation, call allowlisted `invoke_workflow` and present workflow approval cards; report offline/skip nodes explicitly (`allen-laptop` offline is `skipped_offline`, not fleet failure); summarize cause, blast radius, rollback and verification.

### 4.2 Built-in system Agent `ops-assistant`
- Base definition in `AgentRegistry.computeBaseSystemDefinition(id)` (`agent-registry.ts:558`):
  - `id: 'ops-assistant'`, `version: '1.0.0'`, `owner: 'kestreldock'`, `role: 'ops/operator'`, `enabled: true`, `description: 'KDK 网络运维管家（巡检、诊断与受控维护）'`, `chat_exposure: 'assistant'`, `max_turns: 20`, `delegation_enabled: true`, `memory_namespace: 'ops_assistant'`, `allowed_workflows` default bound to the 5 workflow IDs in §6 (note: `AgentDefinitionSchema.allowed_workflows` requires IDs matching `AGENT_ALLOWED_WORKFLOW_ID_RE` and existing published workflows at invoke time — resolve/fail cleanly at call time if a template workflow has not been published/installed yet).
- Make `ops-assistant` a full system overlay agent like `general-assistant`:
  - `isSystemOverlayAgentId` (`dispatcher/core/agent-effective-config.ts:30`): include `'ops-assistant'`.
  - `AgentRegistry` touch points to generalize from hardcoded `'general-assistant'` to a shared `SYSTEM_OVERLAY_AGENT_IDS = ['general-assistant', 'ops-assistant']` list:
    - `computeBaseSystemDefinition` (line 559) — for `ops-assistant` choose `ops/operator` if enabled, else return `null` (logs warning and skips, same pattern as missing researcher role).
    - `reload()` (lines 658–687) — loop both system overlay IDs, apply `overlays[id]` via `mergeOverlayFields` + `resolveEffectiveAgentRuntime`, preserve `chat_exposure: 'assistant'` on merge (note `mergeOverlayFields` at line 611 already forces `base.chat_exposure`).
    - `upsertOverlay` protections (lines 890 `cleanPatch.hidden === true` rejection and 908 `delete nextEntry['hidden']`) and delete protection (line 1196) — apply to `ops-assistant` too so it cannot be hidden/deleted as a hard custom agent, only edited via overlay or disabled via `enabled: false`.
  - Frontend check: search `web/src` for hardcoded `'general-assistant'` in `agent-lifecycle.ts` / `AgentsWorkbench.tsx` / `domain-normalizers.ts` and extend built-in overlay handling (`isBuiltInAgent` / reset-overlay / non-deletable UI logic) to `ops-assistant` so it renders like `general-assistant` rather than a `builtin_role` subagent card. Ensure daily chat selector includes any enabled `chat_exposure === 'assistant'` agent (it already filters by `chat_exposure`, confirm with test).

## 5. Native Tooling Specification

### 5.1 Deterministic `tool_worker` tools (used by preflight and workflow `worker_tool` stages)
All implementations live in a new module `dispatcher/adapters/ops-fleet-tools.ts`. Every tool returns `DeterministicToolRunResult` whose validated `structuredResult` is `{ tool, ok, summary, stats, artifacts }` (strict `schemas/tool-runner-result.json`). **All custom payload fields are placed inside `stats` only**; `ok` is the top-level boolean, `summary` a non-empty human summary string, `artifacts` an array of artifact names (empty array when none). Non-offline task outcomes are reported as data inside `stats` with `ok: true` so the task succeeds.

Strict input zod schemas (all `additionalProperties` rejected in TS validation before running):

| Tool name | Policy tier | Strict `tool_args` input | `stats` output contract |
|---|---|---|---|
| `ops_fleet_snapshot` | `read` | `{ refresh?: boolean }` (no `node_id`/`node_id_hint` keys) | Hub-authoritative snapshot: `{ scope: 'hub_fleet' \| 'unavailable', hub_node_id, hub_version, hub_healthy, checked_at, counts: { total, online, offline, upgrade_eligible, version_mismatch_count, newly_offline_managed_count }, first_offender_node_id: string \| null, suggested_remediation: { action_kind: 'restart_managed_node_service' \| 'none', target_node_id: string \| null, params: Record<string, unknown> }, nodes: [...], error_code?: string }`. Each node entry includes `{ id, online, version, git_commit, pressure_level, latency_ms, circuit_state, managed, purpose, deploy_enabled, tool_readiness, worker_readiness_summary }`. Off-Hub calls Hub MCP `ops_fleet_snapshot` (NOT `list_nodes`). If Hub unreachable/older (`hub_ops_tools_unavailable`), returns `ok: true` for transport observation? **No:** returns `ok: false` ONLY when snapshot itself unavailable (except `ops_fleet_preflight` which always catches); chat/workflows reading `nodes` handle missing safely — policy auto never proceeds with missing metadata. |
| `ops_fleet_preflight` | `read` | `{ ...schedule.preflightArgs, _memory?: ScheduleMemorySnapshot }` (accepts `_memory` key explicitly in schema — never `strict()`-rejects `_memory`!) | Always `ok: true` when tool code ran (including Hub unreachable or nodes down); puts `{ should_wake: boolean, payload: { offline_node_ids, version_mismatches, newly_offline_managed_count, hub_unreachable, first_offender_node_id }, cursor_updates: { fleet_signature, consecutive_preflight_errors } }` in `stats` (plus top-level `summary`). `should_wake` computed inside `stats` read by patched `agent-scheduler.ts` (§5.3 rule 2). |
| `ops_node_diagnostics` | `read` | `{ node_id: string }` (`node_id` required, 1–64 chars safe ID) | `{ node_id, online, version, git_commit, pressure_level, latency_ms, circuit_state, managed, purpose, deploy_enabled, offline_seconds, consecutive_probe_failures, worker_health_summary, resource_summary, error, source_scope: 'hub_federation_probe' \| 'local' } — `managed` defaults `false`, `purpose` defaults `'unknown'`, `deploy_enabled` defaults `false`, `offline_seconds`/`consecutive_probe_failures` default `0` when unknown so all downstream `inputMappings` always find keys and fail closed on missing safety metadata.`. Off-Hub calls Hub MCP `ops_node_diagnostics` (new Hub MCP read tool, §5.3 rule 5). Node offline still returns `ok: true` with `online: false` and `error` string. |
| `ops_hub_cache_audit` | `read` | `{}` | `{ hub_node_id, latest_tag, cached_tags, cache_healthy, all_cached_valid, cache_repairable, invalid_archives, missing_for_latest, summary_detail }`. Off-Hub calls Hub MCP `ops_hub_cache_audit`. |
| `ops_hygiene_preflight` | `read` | `{ ...schedule.preflightArgs, _memory?: ScheduleMemorySnapshot }` (schema allows `_memory`) | `{ should_wake, payload: { temp_items, temp_bytes, disk_free_ratio, reasons }, cursor_updates: { last_preflight_signature } }` in `stats`, top-level `ok: true`, top-level `summary`. Calls local `planSandboxQuarantineCleanup` (`maxAgeMs: 24h`, read-only). `should_wake` true iff `temp_bytes > 2 GiB` or disk free `< 15%` or last verified `hygiene_temp_cleanup` > 36h ago; catches runtime errors into cursor-deduped wake. |
| `ops_hygiene_plan` | `read` | `{}` | `{ temp_items, temp_bytes, retention_items, retention_bytes, temp_preview: { items: number, bytes: number }, retention_preview: { items: number, bytes: number }, temp_apply_params: { max_items: 30, max_bytes: 5368709120 }, retention_apply_params: { max_bytes: 5368709120 }, summary_text }` — `temp_apply_params`/`retention_apply_params` match the `ops_remediate` `params` zod shapes exactly and are passed whole via `inputMappings: { params: ... }`; pure read-only dry-run via `planSandboxQuarantineCleanup` and `LifecycleManager` dry-run plan (`opsRuntime`). |
| `ops_release_dry_run` | `read` | `{ target_tag?: string, target_nodes?: string[] }` | `{ plan_ok: boolean, plan_error?: string, target_tag_resolved, canary_node_id: string \| null, canary_list: string[], remaining_node_ids: string[], eligible_count: number, plan_summary, skipped_summary, phase1_release_params: { scope: 'all', target_tag: string, target_nodes: string[] }, remaining_release_params: { scope: 'nodes', target_tag: string, target_nodes: string[] } }`. `canary_list` has 0 or 1 element (`gcp-us` if eligible else first eligible). Prebuilt `phase1_release_params` and `remaining_release_params` are mapped whole via `inputMappings: { params: '$node.dry_plan.stats.phase1_release_params' }` (no nested object literals in mappings). |
| `ops_suggest_action` | `read` | `{ requested_action: 'auto_suggest' \| 'diagnose_only' \| 'restart_managed_node_service', node_id: string, online: boolean, managed: boolean, purpose?: string \| null, deploy_enabled?: boolean, offline_seconds?: number, consecutive_probe_failures?: number }` | `{ action_kind: 'restart_managed_node_service' \| 'none', params: Record<string, unknown>, reasons: string[] }` — pure rule function, no I/O. Returns `action_kind: 'none'` for `diagnose_only` or when target not eligible/anomaly absent. |
| `ops_policy_evaluate` | `read` | `{ action_kind: string, target_node_id?: string, params?: Record<string, unknown>, preview?: { items?: number, bytes?: number } }` (`action_kind` allows `'none'` for noop preview; unknown other values rejected) | `{ decision: 'auto' \| 'require_approval' \| 'blocked', reasons: string[], circuit_open_until: string \| null, effective_limits: Record<string, number>, empty: boolean }`. Pure preview with NO ledger writes. Off-Hub calls Hub MCP `ops_execute_action` with `dry_run: true` so Hub's authoritative ledger/circuit state is used (no Mac/Hub divergence). For `action_kind === 'none'` returns `empty: true, decision: 'blocked'`. For cleanup actions, `empty` is true when `preview.items === 0` or `preview.bytes === 0` (or params count 0 when `preview` omitted). |
| `ops_remediate` | `execute` | `{ action_kind: <strict enum OPS_ACTION_KINDS>, step_key: string, target_node_id?: string, params?: Record<string, unknown>, approval_node_id?: string }` | `stats`: `{ executed: boolean, deduplicated?: boolean, action_kind, decision: 'auto' \| 'human_approved', verified: boolean, result: Record<string, unknown>, verification: Record<string, unknown>, ledger_id: string }`. **Strict outcome rule:** because `ops_remediate` is ONLY placed on branches that intend to execute, ANY non-executed or unverified outcome — policy `blocked`, policy downgraded to `require_approval` on the `auto` branch (preview drift) without valid approval, missing/invalid `approval_node_id` approval proof, execution error, or post-action verification failure — **THROWS an error** from the `tool_worker` handler (never returns soft `ok: false` payload). Throwing marks the deterministic tool task `failed`, which marks the workflow stage `failed` and stops under default `failurePolicy: 'stop'` (loud failure, never silent green run). Only success or verified idempotent dedup returns `ok: true` (`stats.verified: true`). |

`ops_remediate` closed `action_kind` enum and `opsRuntime` bindings:
- `hygiene_temp_cleanup` (`params` zod `{ max_items?: number (default 30, max 50), max_bytes?: number (default 5 GiB) }`): runs LOCAL `planSandboxQuarantineCleanup({ maxAgeMs: 24h, maxItems, maxBytes })` then `applySandboxQuarantineCleanup` via same-volume `fs.rename` quarantine into `<os.tmpdir()>/kestreldock-hygiene-quarantine/<ledgerId>/` with `manifest.json` and TOCTOU re-checks (§5.3 rule 3). NEVER calls `runRuntimeHygiene` (`fs.rm` permanent delete). Postcheck: re-plan `planSandboxQuarantineCleanup` shows remaining eligible count/bytes reduced by moved amounts and active run count unchanged; returns manifest path and quarantine job dir for `restoreSandboxQuarantineJob` restore.
- `retention_quarantine_apply` (`params` zod `{ max_bytes?: number (max 5 GiB) }`): runs LOCAL `LifecycleManager` (`new LifecycleManager({ config: dispatcher.config, stateStore: dispatcher.stateStore, projectManager: dispatcher.projectManager })`) under configured retention policies only, with new additive bounded apply caps `{ apply: true, maxItems?, maxBytes? }` (§5.3 rule 4) moving expired items to quarantine with SHA-256 manifests (never `purge`). Postcheck: dry-run `plan` pending bytes reduced by applied bytes and zero quarantine errors; returns quarantine paths for `retention restore`.
- `restart_managed_node_service` (`params` zod `{}` — no model free-text fields): on Hub executes via `nodeFederation.restartNode`; off-Hub forwards to Hub MCP `ops_execute_action` which executes `nodeFederation.restartNode` on Hub. Re-checks live node eligibility (`managed: true`, `purpose !== 'development'`, `deploy_enabled !== false`, `id !== hubNodeId`, `id !== localNodeId` unless explicitly local Hub? Never local in auto) and re-checks anomaly condition from fresh probes (≥3 consecutive failures / offline ≥180s or explicit health-down streak recorded in ledger precheck) AND cooldown/rate caps. Executes via existing `nodeFederation.restartNode(id, { reason: 'ops-assistant auto remediation (ledger ...)', waitForOnline: true, waitTimeoutMs: 60_000 })` (uses `POST /ops/restart` → exit code 42 supervisor respawn — no shell, no SSH). Postcheck: `restartNode` online wait + fresh `probeNode` online with expected `node_id`.
- `set_role_concurrency_limit` (hard-floor `require_approval`): executes on Hub (`scope: 'hub_control'`) — reuses `prepareRoleConcurrencyChangeProposal` + `executeApprovedRoleConcurrencyChange` (`operation-runbooks.ts`) with verified persisted approval metadata, preserving fingerprint & rollback. Scope `'local_fs'`/local in `ops_remediate` so Mac runs it on Mac unless forwarded explicitly — restrict Phase 1 `set_role_concurrency_limit` to `scope: 'hub_control'` on Hub via `ops_execute_action` so target scheduler is always Hub.
- `release_rollout` (hard-floor `require_approval`, scope `'hub_control'`): executed ON HUB (`opsRuntime` on Hub calls `previewReleaseUpgrade` / `startReleaseUpgrade` + polls release job status — never shells out to `kdk` or `curl`; off-Hub `ops_remediate` forwards via Hub MCP `ops_execute_action` so Hub owns the job and survives its own restart). `params` zod `{ scope: 'all' | 'nodes', target_tag: string, target_nodes?: string[] }`. Postcheck polls Hub release job until non-running and verifies `node_results` expected statuses (skipped only for `node_offline`/`deployment_disabled`/already up to date as allowed by plan) and target node live versions == target version; Hub reconnect after self-restart retried up to 180s with `ProxyHandler` bypass/direct `fetch` to Tailscale/loopback URL.
- `hub_service_restart` (hard-floor `require_approval`): restarts specified Hub unit via Hub-local detached `systemctl --user` delayed script (only when tool executes on Hub host); `params.service` strictly validated against enum `['kdk-serve.service', 'kdk-web.service']`, never an arbitrary string.
- `hub_cache_warm` (default `auto: true` — non-destructive cache population only): args `{ target_tag? }` downloads/validates official release archive into Hub release cache with SHA-256 + manifest verification via existing release cache updater path (`release-updater` / release cache store). Never restarts services or modifies running versions. Postcheck: `ops_hub_cache_audit` reports cached archive checksum valid. If tag not provided defaults to `latest_tag` from `checkLatestRelease`.
- Closed `OPS_ACTION_KINDS` union for schema and policy: `'hygiene_temp_cleanup' | 'retention_quarantine_apply' | 'restart_managed_node_service' | 'hub_cache_warm' | 'set_role_concurrency_limit' | 'release_rollout' | 'hub_service_restart'`.
- Policy config for `hub_cache_warm`: `auto: true` default in `ops-autonomy.yaml`, still bounded by circuit breaker (2 consecutive failures → `require_approval` for 60m) and ledger concurrency guard (skip/refuse if another `hub_cache_warm` ledger row for same tag is currently `executing`).
- **`ops_remediate` strict failure contract:** never returns soft `ok: false` business outcomes. Every non-executed or unverified outcome throws (task/stage/run `failed` under `failurePolicy: 'stop'`). Every non-throwing return guarantees `ok: true` and `stats.verified: true` (or `stats.deduplicated: true` from a previously verified ledger row).

### 5.2 Native read-only tools for `ops-assistant` (`generic_agent` chat loop)
To avoid self-MCP networking and give the LLM clean typed functions, add `opsQuery?: OpsQueryRuntimeHook` to execution context (`dispatcher/core/types.ts`, next to `workflowInvocation` at line 1215). Wire it in `task-execution-engine.ts` when the effective agent's base role is `ops/operator` (or context flag `opsToolsEnabled` set from trusted role/agent metadata — never from untrusted task payload). Mount tools in `generic-agent.ts` alongside `workflowInvocation` tools and handle them in the tool dispatch loop with compact JSON outputs (hard cap ~24 KiB serialized per result; truncate long arrays with `truncated: true` + pagination cursors):

| Function tool exposed to LLM | Backed by | Inputs |
|---|---|---|
| `ops_fleet_overview` | same service as `ops_fleet_snapshot` | `{ refresh?: boolean }` |
| `ops_node_diagnostics` | same service as `ops_node_diagnostics` | `{ node_id: string }` |
| `ops_local_diagnostic_runbook` | `executeReadOnlyOperationRunbook` (`operation-runbooks.ts`) | `{ runbook_id: 'collect_local_diagnostics' \| 'inspect_scheduler_pressure' \| 'inspect_recent_operations' \| 'inspect_metrics_window', max_bytes?: number }` (explicitly labeled local-node scope in description) |
| `ops_storage_overview` | retention status/plan + `storage_growth` services (local and via Hub read path for Hub storage) | `{ scope?: 'local' \| 'hub' }` |
| `ops_incident_list` | operations incidents store/service (`list_operations_incidents` backing service) | `{ status?: 'open' \| 'acknowledged' \| 'resolved', limit?: number (≤50) }` |
| `ops_autonomy_status` | `ops-autonomy.yaml` effective config (redacted of secrets) + circuit breaker state + last 20 ledger entries summary | `{}` |

Tool budget: total `opsQuery` + `invoke_workflow` + `get_workflow_run` + optional `delegate_subtask` tool count stays small (~8–10 schemas) to limit per-turn prompt tokens. `ops-assistant` default `mcp_tools: []` (no external MCP servers attached unless user adds).

### 5.3 Hard Result-Envelope, Hub-Client & Quarantine Contracts (verified against code)
Builder-check review verified these exact platform behaviors; all tools and templates MUST follow them:

1a. **Workflow `resolvePathValue` nested path extension (MANDATORY engine change in Slice 2 before templates).** Verified `dispatcher/pro/workflow-runtime-policy.ts:100-122` currently splits only at the FIRST dot after `$node.` so `$node.policy_gate.stats.decision` looks up literal key `'stats.decision'` and fails (and `parseConditionAtom` line 175 turns unresolved into `undefined` making comparisons false silently). Change `resolvePathValue` with a shared helper `lookupPathValue(obj, fieldPath)`:
   - First check exact `Object.prototype.hasOwnProperty.call(obj, fieldPath)` and return `{ found: true, value: obj[fieldPath] }` (preserves any legacy flat key containing dots).
   - Otherwise split `fieldPath` on `.` and walk plain object keys one segment at a time (`typeof cur === 'object' && cur !== null && !Array.isArray(cur)` + `hasOwnProperty` at every step); missing segment returns `{ found: false, value: undefined }`.
   - Apply to both `$input.` and `$node.` branches (`workflow-runtime-policy.ts:102-120`). `parseConditionAtom` unchanged (`$node.policy_gate.stats.decision` now resolves through new walker). `resolveNodeInputMappings` non-reference literal strings still pass through as literal values — therefore **static objects/arrays (`params`) MUST be placed in `node.toolArgs` or mapped from a prebuilt `stats` field via `inputMappings`, NEVER inline JSON strings in `inputMappings`**.
   - Regression unit tests in `tests/unit/workflow-nested-path.test.ts` (added to `SECURITY_TEST_FILES`): flat dotted legacy key still preferred, `$node.a.stats.decision` resolves, `$input.foo.bar` resolves, missing intermediate returns `found: false`, array mid-path returns `found: false` (no index traversal needed), `conditionExpression` with `$node.policy_gate.stats.decision == "auto"` evaluates true/false accurately.

1. **`tool_worker` result envelope is strict.** `schemas/tool-runner-result.json` has `additionalProperties: false` with ONLY `{ tool, ok, summary, stats, artifacts }`, and `tool-worker.ts:1808-1814` builds `structuredResult` with exactly those keys (`stats` passes through with `additionalProperties: true`).
   - Therefore every deterministic `ops_*` tool returns `{ ok: boolean, summary: string, stats: { ...all tool-specific payload fields... } }` (implementations use `DeterministicToolRunResult` shape `{ tool, ok, summary, stats, artifacts: [], contextMarkdown }` as required by `runDeterministicTool` return type — builder follows exact `DeterministicToolRunResult` interface fields).
   - Consequently in P15 workflow `inputMappings` and `conditionExpression` strings, custom fields live at **`$node.<nodeId>.stats.<field>`** (and `summary` at `$node.<nodeId>.summary`, `ok` at `$node.<nodeId>.ok`). Every template in §7 follows this path shape.
2. **Preflight result reading & `_memory` injection in `agent-scheduler.ts`:**
   - Today `agent-scheduler.ts:588` sets `toolArgs = { ...schedule.preflightArgs }` without `_memory` for non-custom tools, and lines 622-657 read `should_wake`/`payload`/`cursor_updates` only from top-level `res.result` (except `stdout_preview`).
   - Modify `agent-scheduler.ts` minimally (additive, backward compatible):
     - Pass `_memory: memory` in `toolArgs` for ALL preflight tools (for `custom:` paths merge without duplicating `_memory`).
     - After loading `parsedObj` from `res.result` (and existing `stats.stdout_preview` JSON merge kept intact), resolve preflight fields from top level first and fall back to `parsedObj.stats` object when top-level key absent: `should_wake`/`shouldWake`, `summary`, `payload`, `cursor_updates`/`cursorUpdates` (`stats` object fallback). `ok` check keeps reading top-level `parsedObj.ok` (`false` → preflight error `shouldWake:false`).
   - Ops preflight tools return top-level `ok: true` (probe machinery ran, even if nodes/Hub offline) and put `{ should_wake, payload, cursor_updates, summary }` inside `stats` (also mirror `summary` in top-level `summary`). Tests assert `cursor_updates` actually persist into schedule memory across two preflight invocations.
3. **Hygiene is quarantine-first and bounded — never calls `runRuntimeHygiene({ dryRun:false })`** (`runtime-hygiene.ts:181` uses `fs.rm` permanently and has no caps):
   - Add two new exported functions in `runtime-hygiene.ts` (existing `runRuntimeHygiene` left unchanged for legacy CLI callers):
     - `planSandboxQuarantineCleanup(deps, { maxAgeMs, maxItems, maxBytes })`: reuses the exact scan/safety filter (`!isSymbolicLink()`, `!matchesAnyActiveRun`, `ageMs >= maxAgeMs` with `maxAgeMs >= 24h` hard floor) over `tmpdir` sandbox dirs and stale worktree candidates already in scope; sorts eligible candidates oldest-first and greedily selects within `maxItems`/`maxBytes`; returns `{ temp_items, temp_bytes, candidates: [{ location, name, sizeBytes, ageMs }], remaining_eligible_count, remaining_eligible_bytes }` (`candidates` sorted deterministic by `ageMs` desc then `name` asc).
     - `applySandboxQuarantineCleanup(deps, { candidates: Array<{ location, name }>, quarantineJobId })`: for EACH candidate re-verifies `lstat` non-symlink, `!matchesAnyActiveRun`, and fresh `ageMs >= minMaxAgeMs` (TOCTOU re-check; silently skips any that changed) before moving it via **`fs.rename`** into a same-filesystem quarantine root `<os.tmpdir()>/kestreldock-hygiene-quarantine/<quarantineJobId>/NNN_<name>` (mode `0700`). Same parent filesystem guarantees atomic rename with no EXDEV cross-device copy/delete. Writes `manifest.json` (0600) in the quarantine job dir listing `{ originalPath, quarantinePath, sizeBytes, ageMs, quarantinedAt, sha256: manifestHashOfMetadata }`.
   - Add `restoreSandboxQuarantineJob(quarantineJobDir)` helper (renames each entry back to `originalPath` only if `originalPath` is currently free, atomic rename back) exposed to ops manual instructions/CLI.
   - Quarantine root itself ages out via normal tmpdir hygiene only after a minimum 7-day retention — auto hygiene NEVER includes `kestreldock-hygiene-quarantine` itself in its candidate name filter (explicitly exclude name prefix `kestreldock-hygiene-quarantine`). Test verifies moved dirs can be restored byte-identically and no active run or symlink is ever touched.
4. **Retention apply via `LifecycleManager` (quarantine-first, bounded):**
   - Construct on demand inside `opsRuntime` (NOT per-dispatch new `KestrelDockDispatcher`) using the exact existing pattern from `dispatcher/cli/index.ts:2276-2280`: `new LifecycleManager({ config: dispatcher.config, stateStore: dispatcher.stateStore, projectManager: dispatcher.projectManager })` — `opsRuntime` provider is constructed ONCE on `KestrelDockDispatcher` (or passed via callback capturing `this` dispatcher) and passed down into `task-execution-engine.ts` alongside `deploymentAuthorization`. Builder exposes `getOpsToolRuntime()` on `KestrelDockDispatcher` or builds closure with `config`, `stateStore`, `projectManager`, `nodeFederation`, release updater methods, and `stateStore` ops-autonomy repo.
   - Add additive optional caps to `LifecycleManager.run` / plan-apply path (inspect `lifecycle-manager.ts:894` exact signature): `{ apply: true, maxItems?, maxBytes? }` — default omitted preserves current unlimited behavior for existing callers; when caps supplied, apply only the first items within both caps from deterministic plan order and return `{ appliedCount, appliedBytes, deferredCount, quarantineJobs }`. Postcheck re-runs `plan` and verifies remaining eligible bytes/count reduced accordingly and zero errors.
5. **Hub-authoritative snapshot & remediation across nodes (new Hub MCP tools):**
   - Problem: `list_nodes` MCP (`mcp-server.ts` `compactListNodesResult` / `dispatcher.listNodes`) lacks `managed`, `purpose`, `deploy_enabled`, `circuit_state` and local-only Hub `DeploymentProfileStore` metadata, which autonomy needs. Also Mac does not have remote VPS tokens in local `nodes.yaml` — only Hub has them. Therefore Hub performs Hub-registry-based probes, autonomy evaluation and remote node restarts.
   - Add shared pure/service functions in `dispatcher/core/ops-fleet-service.ts`:
     - `buildHubAuthoritativeFleetSnapshot(dispatcher)` → `{ ok: true, scope: 'hub_fleet', hub_node_id, hub_version, checked_at, hub_healthy: true, counts: { total, online, offline, upgrade_eligible, version_mismatch_count, newly_offline_managed_count }, first_offender_node_id: string | null, nodes: [...] }` combining `nodeFederation.probeAllNodes({ enabledOnly: false })` + `DeploymentProfileStore` (`deployment-profiles.yaml` via `getProfile`) fields `managed`, `purpose`, `deploy_enabled` + node `circuit` state + tool/worker readiness summary + version mismatch vs Hub release check. Also computes `newly_offline_managed_count` and `first_offender_node_id` from persisted preflight cursors passed as input `{ previousSignature?: ... }` or deterministic baseline.
     - `executeOpsRemediateOnHub(dispatcher, req)` → runs the exact `ops_remediate` core logic on Hub (`evaluateOpsActionAutonomy` with Hub-local ledger, `isWorkflowStageApproved` when `req.local_workflow_approval` present, or off-Hub verified human confirmation rule below).
   - Register two new Hub MCP tools in `dispatcher/core/mcp-server.ts` and add both names to `MCP_TOOL_GROUPS.ops` in `mcp-tool-groups.ts` (so `ops` group tooling has coherent scope; `ops-assistant` chat tools do NOT expose them — `ops-assistant` LLM only gets the `opsQuery` read-only functions in §5.2):
     - MCP `ops_fleet_snapshot` (read-only): input `{ refresh?: boolean }` (strict schema), returns `buildHubAuthoritativeFleetSnapshot` JSON (whitelisted fields only, no tokens/URLs with secrets).
     - MCP `ops_hub_cache_audit` (read-only): input `{}` (strict schema), returns Hub cache audit JSON (`cache_healthy`, `all_cached_valid`, `cache_repairable`, cached tags, sha256 check summary).
     - MCP `ops_node_diagnostics` (read-only): input strict `{ node_id: string }`, returns `nodeFederation.probeNode(node_id, { forceRefresh: true, timeoutMs: 4000 })` + Hub `DeploymentProfileStore` metadata + probe `info` summaries (`worker_health` summary, `resource_profile`, version, commit) and last-1h task failure counts from Hub `stateStore` for tasks associated with this node. Backs off-Hub `tool_worker` `ops_node_diagnostics`.
     - MCP `ops_execute_action` (privileged deterministic action/policy tool — invoked ONLY by `opsRuntime` client, never exposed to any LLM `tools` list): input strict zod `{ action_kind: string, dry_run?: boolean, params?: Record<string, unknown>, target_node_id?, step_key?, caller_node_id, human_approval?: { workflow_run_id, node_id, approver_id, approved_at, action_hash }, local_approval?: { workflow_run_id, approval_node_id } }`. Also add `ops_policy_evaluate` off-Hub uses `ops_execute_action` with `dry_run: true` (never executes, no ledger write, returns policy preview `{ decision, reasons, circuit_open_until, effective_limits, empty }` computed on Hub). For `dry_run !== true`, runs `executeOpsRemediateOnHub`:
       - Evaluates Hub-local autonomy policy fresh.
       - If policy `auto` → executes (caller cannot force auto; policy decides).
       - If policy `blocked` → hard refused ALWAYS (`ok: false, decision: 'blocked'`), even if `human_approval` supplied.
       - If policy `require_approval` → requires valid `human_approval` envelope with `action_hash = sha256(canonicalJson({ action_kind, target_node_id, params }))` matching live computed hash and `approver_id` non-empty (same trust level as Hub REST `/api/system/upgrade` which accepts Bearer master token + `confirm: true`; Bearer auth on MCP already authenticates operator control channel). Hub records `approver_id` in ledger (`approverId` from verified caller workflow, e.g. `mac-m5:operator`) and executes. Hub cannot independently read Mac's `stateStore`, which is why Mac-side `ops_remediate` ONLY attaches `human_approval` after verifying Mac's persisted workflow `approval` stage `status === 'succeeded' && approvalDecision.status === 'approved'` and matching `action_hash`.
     - Off-Hub `tool_worker` `ops_fleet_snapshot`, `ops_hub_cache_audit`, `ops_policy_evaluate` (policy evaluated against Hub-authoritative snapshot + Hub policy config? For policy preview on Mac, Mac reads Hub snapshot metadata and applies shared policy code locally; final execution policy always re-evaluated on Hub) and `ops_remediate` (off-Hub mode) call Hub MCP `ops_fleet_snapshot` / `ops_hub_cache_audit` / `ops_execute_action` via `OpsHubClient` (bounded JSON/MCP HTTP client with Bearer token from env/file; registers token with `registerSecretForRedaction`).
     - Compatibility: if Hub is still an older version without these MCP tools, `OpsHubClient` surfaces typed `error.code = 'hub_ops_tools_unavailable'`; off-Hub auto-restart policy treats missing protected-metadata evidence as `require_approval` (never `auto`), and chat `ops_fleet_overview` explains that Hub needs upgrading once before remote ops queries work.

## 6. Autonomy Policy Engine & Ledger

### 6.1 Config file `~/.kestreldock/ops-autonomy.yaml`
Strict zod schema (`OpsAutonomyConfigSchema`, unknown keys rejected; loaded via cached read with mtime check; invalid file falls back to **all writes `require_approval`** + logs error — never fail-open to auto):

```yaml
version: 1
enabled: true
default_policy: require_approval
actions:
  hygiene_temp_cleanup:
    auto: true
    min_age_hours: 24          # hard floor >= 24
    max_items_per_run: 30      # hard ceiling 50; effective min
    max_bytes_per_run: 5368709120
  retention_quarantine_apply:
    auto: true
    max_bytes_per_run: 5368709120
  restart_managed_node_service:
    auto: true
    min_consecutive_probe_failures: 3  # hard floor >= 3
    min_offline_seconds: 180           # hard floor >= 180
    cooldown_minutes: 45              # hard floor >= 30
    max_per_node_per_day: 2           # hard ceiling 2 in v1
  hub_cache_warm:
    auto: true                        # only downloads + SHA256-verifies cache archive; never touches live versions/services
  set_role_concurrency_limit:
    auto: false                # schema enum only allows false in v1 (hard floor)
  release_rollout:
    auto: false
  hub_service_restart:
    auto: false
circuit_breaker:
  max_consecutive_failures: 2  # hard range 1–5
  window_minutes: 60
  open_minutes: 60
```

### 6.2 SQLite table `ops_autonomy_ledger` (idempotent migration in `schema.ts`)
Columns:
- `ledger_id TEXT PRIMARY KEY`
- `idempotency_key TEXT NOT NULL UNIQUE` (computed from trusted run context + static `step_key`, never LLM text)
- `action_kind TEXT NOT NULL`
- `target_node_id TEXT` (nullable for fleet/hub actions)
- `decision TEXT NOT NULL` (`'auto' | 'require_approval' | 'blocked'`)
- `status TEXT NOT NULL` (`'pending_decision' | 'awaiting_approval' | 'approved' | 'rejected' | 'executing' | 'succeeded' | 'failed' | 'blocked'`)
- `policy_reasons_json TEXT NOT NULL`
- `params_json TEXT NOT NULL` (redacted via `redactSensitiveJson`, ≤8 KiB)
- `precheck_json TEXT` (bounded ≤16 KiB)
- `result_json TEXT`
- `verification_json TEXT`
- `workflow_run_id TEXT`, `approval_node_id TEXT` (nullable; links to authoritative workflow approval)
- `initiator TEXT NOT NULL` (`'schedule' | 'workflow' | 'chat'`), `actor TEXT NOT NULL` (`'ops-autonomy'` or operator id)
- `created_at TEXT NOT NULL`, `started_at TEXT`, `finished_at TEXT`
Indexes: `idempotency_key` `UNIQUE`, `(action_kind, status, created_at DESC)`, `(action_kind, target_node_id, created_at DESC)`, `(workflow_run_id)`.
Companion circuit table `ops_autonomy_circuit`: `action_kind TEXT PRIMARY KEY`, `open_until TEXT` (nullable — NULL means closed), `consecutive_failures INTEGER NOT NULL DEFAULT 0`, `updated_at TEXT NOT NULL`.
New repository `dispatcher/core/store/ops-autonomy-repository.ts` wrapped by `StateStore` thin methods (follows existing repository pattern and `module-boundaries.test.ts`).

### 6.3 `evaluateOpsActionAutonomy` (pure deterministic function in `ops-autonomy-policy.ts`)
Inputs: action kind, target node summary (`id`, `managed`, `purpose`, `deploy_enabled`, `online`, `isHub`), normalized params, precheck observations (probe failure count/duration, cleanup dry-run item/byte counts), ledger aggregates (last 24h auto-restart count for node, last auto action time, recent failures for action kind), circuit open-until timestamp, config, `now`.

Returns `{ decision, reasons, effective_limits, circuit_open_until }`:
1. Target safety hard checks first → `blocked` if:
   - unknown action kind (outside enum) or unknown `target_node_id` when action targets a node;
   - action requires node and target is `managed === false` OR `purpose === 'development'` OR `deploy_enabled === false` (for restart) — `blocked` (never approvable in auto; human workflow on protected node still denied for restart);
   - target is Hub (`isHub`) for `restart_managed_node_service` → `blocked` (Hub restart only via `hub_service_restart` with approval).
2. Hard-floor action (`release_rollout`, `hub_service_restart`, `set_role_concurrency_limit`) → `require_approval` (never `blocked` solely for needing approval; `blocked` only on invalid params/targets).
3. Circuit open (`circuit_open_until > now`) → `require_approval` with reason `circuit_open`.
4. Whitelist `auto !== true` or config `enabled: false` → `require_approval`.
5. Action-specific limits violated (cleanup items/bytes caps, restart anomaly streak <3 / offline <180s / cooldown <45m / count in last 24h ≥2) → `require_approval` (with specific reason codes; for restart when anomaly condition itself is false and node is healthy, also `require_approval` with reason `anomaly_threshold_not_met` so manual requests still possible if human insists, but never auto).
6. Otherwise `auto`.

### 6.4 Ledger lifecycle, idempotency & circuit breaker
- `ops_policy_evaluate` is pure read-only (no DB writes) so previewing policy never pollutes execution history or budgets.
- `ops_remediate` owns ledger writes. Idempotency key is `sha256((callContext.parentRunId ?? callContext.taskRunId) + ':' + step_key)`; `INSERT` (or `SELECT` on `UNIQUE` conflict) gives exactly one ledger row per logical workflow step per parent run:
  - If existing row `status === 'succeeded'`: return stored `result_json`/`verification_json` with `executed: false, deduplicated: true` and do NOT run side effects again.
  - If existing row `status IN ('executing', 'pending_decision')`: **throw `Error('ops_remediate_in_progress')`** (loud concurrent-duplicate guard; never returns a soft success or fake dedup while side effects are unverified).
- New row inserted with `status = 'pending_decision'` and computed `decision`. `require_approval` rows move to `awaiting_approval` on first refusal; on a later call with valid persisted workflow approval (`isWorkflowStageApproved` true) or fresh `auto` decision, atomically transition `pending_decision/awaiting_approval → executing` via conditional `UPDATE ... WHERE status IN ('pending_decision', 'awaiting_approval')` (check `changes === 1` before running side effects).
- After execution + verification: write `succeeded` only if `verified`, else `failed` with `finished_at`.
- Circuit state stored in `ops_autonomy_circuit` (`action_kind TEXT PRIMARY KEY, open_until TEXT NOT NULL, consecutive_failures INTEGER NOT NULL, updated_at TEXT NOT NULL`) plus computed from trailing terminal ledger rows (`succeeded`/`failed` ordered by `finished_at DESC` within `window_minutes`): on each `failed` completion count trailing consecutive `failed` rows; if count ≥ `config.circuit_breaker.max_consecutive_failures`, set `open_until = now + open_minutes`. Any verified `succeeded` completion sets `open_until = ''` / clears open state (`open_until` set to `1970-01-01T00:00:00.000Z` or NULL — use nullable `open_until TEXT` column to avoid sentinel dates). `evaluateOpsActionAutonomy` also checks trailing rows dynamically so stale `open_until` from an older window never wedges permanently.
- Ledger writes also emit an audit/metric record through `stateStore` existing audit/event mechanism if available (non-fatal on audit sink error).

## 7. Exclusive Workflows Specification

### 7.1 Verified P15 DAG semantics that ALL templates in this design obey
Verified in `workflow-coordinator.ts:2163-2275`, `workflow-runtime-policy.ts:289-370` and `tests/integration/p15-workflow-platform.test.ts:299-370`:
- Edges: `{ from, to, condition? }`. `condition: 'true'` (or `'false'`) on an edge from a `condition` node tests `fromNode.output.matched` (boolean). Custom edge `condition` expressions also work, but this design uses explicit `condition` nodes + `'true'` edge conditions for clarity and schema safety.
- **Skip cascades through dependencies:** `evaluateIncomingEdgeSkip` skips a pending node if **any** dependency (`dependsOn` ∪ incoming edge `from` ids) has stage status `'skipped'`, or any incoming edge condition evaluates false. Therefore:
  1. NEVER merge mutually exclusive branches back into one downstream node — the skipped branch dependency would cause the merged node to be skipped.
  2. NEVER put a skippable node (`approval` guarded by a `condition` edge, or branch-specific stage) as an upstream dependency of a node that must also run on the other branch.
  3. `condition` nodes themselves always finish with `status: 'succeeded'` and `output: { matched: boolean }` (unless expression invalid → stage `failed`, which would skip downstream and fail run). `conditionExpression` syntax supports `$input.*` and `$node.<id>.<field>` dot paths (string literal quotes allowed; `[]{}();\` and backticks are rejected by regex) with `== != >= <= > <`, `&&`, `||`, `!`.
- **`approval` node outcomes:** before decision → run and stage become `awaiting_approval` (workflow execution pauses cleanly). On operator approve → stage `succeeded`, `output: { approved: true, approverId, note }`. On reject → stage `failed` (`output.approved: false`, reason `approval_rejected`) and downstream stops under default `failurePolicy: 'stop'` — run finishes failed with clear `approval_rejected` cause (native P15 behavior shared by all release workflows; acceptable and intended for rejected remediation).
- **Stage outputs are globally visible by node id:** `upstreamOutputs` passed to condition/mapping resolution includes `st.output` of every stage regardless of edges; edges govern ordering and skip gating only. `inputMappings` uses `$input.*` and `$node.<id>.<field>` (`workflow-coordinator.ts` `resolveNodeInputMappings`).
- `worker_tool` nodes dispatch `role: 'general/tool_runner'` with `inputs.tool = node.toolName` and `inputs.tool_args = { ...node.toolArgs, ...mappedInputs }` (and `inputMappings` map into `tool_args` — builder confirms exact mapping target for `worker_tool` in `workflow-coordinator.ts:3779` / schema `inputMappings` resolution: line 3789 spreads `mappedInputs` directly into `dispatchToolArgs`, so `node.inputMappings` keys become top-level `tool_args` keys alongside static `node.toolArgs`). Pin local placement by leaving `nodeId`/remote node assignment unset (or setting the schema's local node field if required — verify `isLocal` at `workflow-coordinator.ts` is true when no remote node assigned).
- Branch layout used by this design (canonical non-converging pattern): a backbone of always-run nodes feeds explicit `condition` nodes; each mutually exclusive branch runs its own stages and ends in its own `artifact` report node with NO downstream node after it that depends on other branches. `p15-workflow-platform.test.ts` proves a run finishes `status: 'succeeded'` with sibling branch stages `skipped`.

### 7.2 "Exclusive" semantics and idempotent installation
- `ops-assistant` `allowed_workflows` lists the 5 workflow IDs below (`max 16` limit respected). Native `invoke_workflow` is therefore allowlisted for `ops-assistant` while other agents do not get them in `allowed_workflows`. Users can still view, manually run, and approve them in Dashboard `工作流` (intentional transparency).
- Ship workflow JSON templates in `workflows/ops/*.json`:
  - IDs (all match workflow ID regex — builder confirms exact regex e.g. letters/digits/dots/dashes):
    - `ops.fleet-patrol` (W1)
    - `ops.hub-guardian` (W2)
    - `ops.node-remediate` (W3)
    - `ops.release-rollout-supervisor` (W4)
    - `ops.system-hygiene` (W5)
  - Use dotted IDs like existing `topic-to-narrated-video` conventions; confirm `AGENT_ALLOWED_WORKFLOW_ID_RE` accepts dots (it governs `allowed_workflows` entries — check regex in `agent-registry.ts` before hardcoding IDs; adjust ID characters consistently everywhere).
- `ensureOpsBuiltinAssets()` runs once during long-lived daemon `dispatcher.init()` (never in CLI read-only commands — gate on `shouldRecover` / daemon mode flag, or better in `web/server.ts` and `remote-server.ts` startup alongside `dispatcher.init()` so short-lived CLI `kdk node list` never mutates workflows/schedules):
  - Idempotently validates and publishes each template at `1.0.0` via existing `WorkflowCoordinator` methods if no published `1.0.0` exists; never overwrites or deprecates an operator-modified active version.
  - Creates 3 P35 schedules for W1/W2/W5 **with `enabled: false`** (opt-in by operator after reviewing whitelist policy) only if schedule id (deterministic fixed ids e.g. `sch_ops_fleet_patrol`, `sch_ops_hub_guardian`, `sch_ops_system_hygiene` — pass explicit fixed schedule id if create schema supports or find existing by exact name `Ops 全网巡检` etc. and reuse) is not already present. Never resets operator's enable/disable choice on restart.

### 7.3 W1 `ops.fleet-patrol` — 全网巡检与异常分流
- **Schedule (created `enabled: false`):** `name: 'Ops 全网巡检'`, `target_kind: 'workflow'`, `target_id: 'ops.fleet-patrol'`, `trigger_kind: 'interval'`, `interval_seconds: 300`, `preflight_tool: 'ops_fleet_preflight'`, `preflight_args: {}`, `overlap_policy: 'skip'`, `misfire_policy: 'skip_stale'`, `max_daily_runs: 288`, `daily_token_budget: 200000`.
- **Scheduler preflight payload handoff:** builder verifies exact field name under which preflight `payload` enters workflow `mergedInputs` in `agent-scheduler.ts` (lines ~830–940 before `startWorkflowRun`); set `inputMappings` below to that exact path (`$input.<preflightPayloadField>`) — add an integration assertion with real `AgentScheduleService` trigger, not guessed field name.
- **Nodes (linear main path + one non-converging optional branch):**
  1. `collect_snapshot` (`worker_tool`, `toolName: 'ops_fleet_snapshot'`, `toolArgs: {}`, `dependsOn: []`).
  2. `analyze_patrol` (`agent`, `roleId: 'ops/operator'`, `maxTurns: 4`, `dependsOn: ['collect_snapshot']`, `inputMappings` mapping `snapshot` and `preflight_payload` — verified paths): produces concise Chinese anomaly/health summary in `summary`. Default `agentId` unset (uses `roleId` with model defaults of `ops/operator`; keeps node simple and avoids requiring chat-exposure resolution — if schema requires `agentId` for agent stages or prefers it, set `agentId: 'ops-assistant'` consistently in all templates and test).
  3. `save_report` (`artifact` node per P15 schema — e.g. `artifactName: 'ops-patrol-report'`, `inputMappings` mapping markdown/summary fields per existing `artifact` node convention; builder follows exact `artifact` schema in `WorkflowNodeDefinition` rather than inventing fields, `dependsOn: ['analyze_patrol']`). Always runs because `analyze_patrol` never condition-skips.
  4. `cond_has_critical` (`condition`, `dependsOn: ['collect_snapshot']`, `conditionExpression: "$node.collect_snapshot.stats.counts.newly_offline_managed_count > 0 || $node.collect_snapshot.stats.hub_healthy == false"`, pure deterministic `condition` node, never reads LLM booleans). Both `save_report` and `cond_has_critical` run on independent non-skipped upstream chains (`analyze_patrol` and `collect_snapshot` respectively), and `cond_has_critical` only gates the remediation fork.
  5. **Do NOT use `subworkflow` to call W3 from W1** (`workflow-coordinator.ts:2785-2794` marks parent stage `failed` with `subworkflow_failed` when child pauses `awaiting_approval` or exceeds `timeoutSeconds ?? 60`). Instead use inline remediation in W1 sourced from ONE deterministic field — `$node.collect_snapshot.stats.suggested_remediation` (`{ action_kind: 'restart_managed_node_service' | 'none', target_node_id: string | null, params: object }`) — no separate `suggest_w1_action` LLM or rule stage:
     - `rem_policy` (`worker_tool`, `ops_policy_evaluate`, `dependsOn: ['cond_has_critical']`, static `toolArgs: {}`, `inputMappings: { action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind', target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id', params: '$node.collect_snapshot.stats.suggested_remediation.params' }`, edge `{ from: 'cond_has_critical', to: 'rem_policy', condition: 'true' }`).
     - Three `condition` nodes `dependsOn: ['rem_policy']`:
       - `cond_rem_noop` (`$node.rem_policy.stats.empty == true || $node.rem_policy.stats.decision == 'blocked'`)
       - `cond_rem_auto` (`$node.rem_policy.stats.decision == 'auto' && $node.rem_policy.stats.empty != true`)
       - `cond_rem_manual` (`$node.rem_policy.stats.decision == 'require_approval' && $node.rem_policy.stats.empty != true`)
     - Three non-converging terminal leaves (no merges):
       - `rem_noop_report` (`artifact` node with `artifactName: 'ops-patrol-remediation-noop'`, `dependsOn: ['cond_rem_noop']`, edge `'true'` from `cond_rem_noop`).
       - `exec_rem_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_rem_auto']`, edge `'true'` from `cond_rem_auto`, static `toolArgs: { step_key: 'w1_remediate' }`, `inputMappings: { action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind', target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id', params: '$node.collect_snapshot.stats.suggested_remediation.params' }`) → `rem_auto_report` (`artifact`, `dependsOn: ['exec_rem_auto']`).
       - `rem_human_gate` (`approval`, `dependsOn: ['cond_rem_manual']`, edge `'true'` from `cond_rem_manual`, `approverPolicy: 'ops_autonomy_review'`, `inputMappings` mapping `reasons` from `$node.rem_policy.stats.reasons` and `diagnosis` summary from `$node.analyze_patrol.summary`) → `exec_rem_manual` (`worker_tool`, `ops_remediate`, `dependsOn: ['rem_human_gate']`, static `toolArgs: { step_key: 'w1_remediate', approval_node_id: 'rem_human_gate' }`, same `inputMappings` for `action_kind`/`target_node_id`/`params` as `exec_rem_auto`) → `rem_manual_report` (`artifact`, `dependsOn: ['exec_rem_manual']`).
  6. `save_report` (`artifact`) depends ONLY on `analyze_patrol` (never skipped) so patrol report always writes; unselected remediation branches end `skipped` and workflow finishes `succeeded` (or `awaiting_approval` while `rem_human_gate` pending). All `artifact` nodes use minimal schema fields (`artifactName` + `inputMappings` — builder matches P15 `artifact` schema fields from `workflow-definition.ts`, never invents fields).

### 7.4 W2 `ops.hub-guardian` — Hub 控制平面与升级缓存守护
- **Schedule (created `enabled: false`):** `interval_seconds: 900` (15m), `preflight_tool: 'ops_fleet_preflight'` (Hub health included in its signature — note `ops_fleet_preflight` runs via local `tool_runner` on workflow host, which for Hub-local queries hits Hub directly).
- **Inputs:** `{}` (none required).
- **Non-converging fork after two always-run parallel read stages:**
  - `cache_audit` (`worker_tool`, `ops_hub_cache_audit`, `dependsOn: []`) and `hub_probe` (`worker_tool`, `ops_fleet_snapshot`, static `toolArgs: {}` — `dependsOn: []`).
  - Three `condition` nodes all `dependsOn: ['cache_audit', 'hub_probe']`:
    - `cond_ok` (`conditionExpression`: Hub healthy AND cache healthy expression using `$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.all_cached_valid == true`)
    - `cond_cache_repair` (`conditionExpression`: `$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.latest_cached_or_missing != true` — use simple clean boolean fields exposed by `ops_hub_cache_audit` such as `cache_healthy` and `cache_repairable` so expressions stay trivial: `$node.cache_audit.stats.cache_repairable == true`)
    - `cond_service_issue` (`conditionExpression`: `$node.hub_probe.stats.hub_healthy == false`)
  - Branch 1: `ok_report` (`artifact`, `dependsOn: ['cond_ok']`, edge `{ from: 'cond_ok', to: 'ok_report', condition: 'true' }`).
  - Branch 2: `warm_policy` (`worker_tool`, `ops_policy_evaluate`, static `toolArgs: { action_kind: 'hub_cache_warm' }`, `dependsOn: ['cond_cache_repair']`, edge `cond_cache_repair → warm_policy` condition `'true'`) → `cond_warm_auto` (`condition` on `$node.warm_policy.stats.decision == 'auto'`, `dependsOn: ['warm_policy']`) →
    - `warm_auto` (`worker_tool`, `ops_remediate`, `toolArgs: { action_kind: 'hub_cache_warm', step_key: 'w2_warm_auto' }`, `dependsOn: ['cond_warm_auto']`, edge condition `'true'`) → `warm_auto_report` (`artifact`, `dependsOn: ['warm_auto']`).
    - `cond_warm_manual` (`condition` on `$node.warm_policy.stats.decision == 'require_approval'`, `dependsOn: ['warm_policy']`) → `warm_approval` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['cond_warm_manual']`, edge condition `'true'`, `inputMappings` from `warm_policy` reasons) → `warm_manual` (`worker_tool`, `ops_remediate`, `toolArgs: { action_kind: 'hub_cache_warm', step_key: 'w2_warm_manual', approval_node_id: 'warm_approval' }`, `dependsOn: ['warm_approval']`) → `warm_manual_report` (`artifact`, `dependsOn: ['warm_manual']`).
  - Branch 3: `restart_hub_policy` (`worker_tool`, `ops_policy_evaluate`, static `toolArgs: { action_kind: 'hub_service_restart' }`, `dependsOn: ['cond_service_issue']`, edge `'true'`) → `restart_hub_approval` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['restart_hub_policy']`, `inputMappings` mapping policy reasons + Hub health output for reviewer) → `restart_hub_exec` (`worker_tool`, `ops_remediate`, static `toolArgs: { action_kind: 'hub_service_restart', step_key: 'w2_restart_hub', approval_node_id: 'restart_hub_approval', params: { service: 'kdk-serve.service' } }` — static object lives in `toolArgs`, no `inputMappings` for `params` and no undeclared `hub_service` workflow input; `kdk-serve.service` fixed default, `kdk-web.service` only via separate explicit template/input validated by enum) → `restart_hub_report` (`artifact`, `dependsOn: ['restart_hub_exec']`).
  - Builder adds unit test with real workflow engine running Branch 1 and Branch 2 to prove non-taken branches end `skipped` and run status `succeeded`.

### 7.5 W3 `ops.node-remediate` — 单节点诊断与受控修复（白名单自治核心）
- **Inputs schema:**
  - `node_id` (string, required)
  - `symptom` (string, optional, max 500)
  - `requested_action` (string enum `['auto_suggest', 'diagnose_only', 'restart_managed_node_service']`, default `'auto_suggest'`) — single-node remediation acts on `node_id` (service restart); local file hygiene belongs to W5 so W3 never runs local cleanup under a remote node's label. Closed enum also excludes `release_rollout` and Hub restarts.
- **Execution target invariant:** all execution `inputMappings` bind `target_node_id` from `$input.node_id` (never from LLM text). Also in `ops_suggest_action` and `ops_remediate`, if `requested_action === 'diagnose_only'`, `action_kind` resolves to none and `policy_gate` returns `empty: true` so W3 flows to `report_noop` with zero side effects.
- **DAG:**
  1. `diag` (`worker_tool`, `ops_node_diagnostics`, `inputMappings: { node_id: '$input.node_id' }`, `toolArgs: {}`, `dependsOn: []`) — always runs, returns structured `online`, `managed`, `purpose`, `deploy_enabled`, probe error/latency, last failure counts and summary; task-level `ok: true` even if node offline.
  2. `suggest_action` (`worker_tool`, `ops_suggest_action`, `dependsOn: ['diag']`, static `toolArgs: {}`, `inputMappings`: `{ requested_action: '$input.requested_action', node_id: '$input.node_id', online: '$node.diag.stats.online', managed: '$node.diag.stats.managed', purpose: '$node.diag.stats.purpose', deploy_enabled: '$node.diag.stats.deploy_enabled', offline_seconds: '$node.diag.stats.offline_seconds', consecutive_probe_failures: '$node.diag.stats.consecutive_probe_failures' }`) — deterministic rule output `stats.action_kind` (`'restart_managed_node_service'` or `'none'`) and `stats.params`.
  3. `policy_gate` (`worker_tool`, `ops_policy_evaluate`, `dependsOn: ['suggest_action']`, static `toolArgs: {}`, `inputMappings`: `{ action_kind: '$node.suggest_action.stats.action_kind', target_node_id: '$input.node_id', params: '$node.suggest_action.stats.params' }`) — returns `stats.decision` (`auto`/`require_approval`/`blocked`) and `stats.empty` (`action_kind === 'none'` → `empty: true`).
  4. Three `condition` nodes `dependsOn: ['policy_gate']` (all expressions tested with real evaluator):
     - `cond_blocked` = `$node.policy_gate.stats.empty == true || $node.policy_gate.stats.decision == 'blocked'`
     - `cond_auto` = `$node.policy_gate.stats.decision == 'auto' && $node.policy_gate.stats.empty != true`
     - `cond_manual` = `$node.policy_gate.stats.decision == 'require_approval' && $node.policy_gate.stats.empty != true`
  5. Three non-converging terminal branches (no node depends on branches from two different paths):
     - **Noop/blocked:** `report_noop` (`artifact` with `artifactName: 'ops-remediate-report'`, `dependsOn: ['cond_blocked']`, edge `{ from: 'cond_blocked', to: 'report_noop', condition: 'true' }`).
     - **Auto path:** `exec_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_auto']`, edge `{ from: 'cond_auto', to: 'exec_auto', condition: 'true' }`, static `toolArgs: { step_key: 'w3_remediate' }`, `inputMappings: { target_node_id: '$input.node_id', action_kind: '$node.suggest_action.stats.action_kind', params: '$node.suggest_action.stats.params' }`) → `report_auto` (`artifact` with `artifactName: 'ops-remediate-report'`, `dependsOn: ['exec_auto']`, `inputMappings: { result: '$node.exec_auto.stats.result', verification: '$node.exec_auto.stats.verification', summary: '$node.exec_auto.summary' }`).
     - **Manual path:** `human_gate` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['cond_manual']`, edge `{ from: 'cond_manual', to: 'human_gate', condition: 'true' }`, `inputMappings: { action_kind: '$node.suggest_action.stats.action_kind', params: '$node.suggest_action.stats.params', reasons: '$node.policy_gate.stats.reasons' }`) → `exec_manual` (`worker_tool`, `ops_remediate`, `dependsOn: ['human_gate']`, static `toolArgs: { step_key: 'w3_remediate', approval_node_id: 'human_gate' }`, `inputMappings` identical to `exec_auto`) → `report_manual` (`artifact` with `artifactName: 'ops-remediate-report'`, `dependsOn: ['exec_manual']`, `inputMappings` same shape as `report_auto`).
  6. Optional user-facing narrative: `ops-assistant` chat presents the workflow result via `invoke_workflow`/`get_workflow_run` summary — W3 itself does not need an LLM stage at all! Keep W3 **100% deterministic (0 LLM tokens inside W3)**; all reasoning happens in `ops-assistant` chat before/after calling W3, or in W1's optional `analyze_patrol` summary stage. This keeps remediation workflows fast, predictable and cheap. (Remove `propose_action` LLM stage from W3 entirely; `propose_action` is not referenced anywhere else.)

### 7.6 W4 `ops.release-rollout-supervisor` — 版本漂移治理与金丝雀升级监督
- **Inputs:**
  - `target_tag` (string, optional default `''` → latest GitHub release)
  - `target_nodes` (array of strings, optional; empty → all eligible managed online nodes)
  - `promote_remaining` (string enum `'manual' | 'after_canary'`, default `'manual'`)
- **NO `quality_gate` nodes are used anywhere in ops templates** (`quality_gate` default policy fails with `technical_validity_unknown` when no upstream `verificationResult` exists, or always passes when disabled — it cannot express our checks). All gates use pure `condition` nodes + `edge.condition` (`'true'` continues main chain; `'false'` goes to its own terminal failure report leaf — never merges branches).
- **Hub restart safety during rollout:** Phase 1 Hub self-upgrade restarts Hub services. When workflow runs on `mac-m5` (default placement on Mac), Mac coordinator survives Hub restart while Hub's release updater owns the Hub upgrade job (and `ops_remediate` in Hub-client mode polls Hub job/status with reconnect retry until healthy). On Hub-local execution, `opsRuntime` release path uses Hub's existing detached job/restart mechanism; builder verifies workflow resume via `recoverInterruptedWorkflowRuns` or documents Hub-local manual run caveat. Off-Hub `opsRuntime` invokes Hub release execution via authenticated Hub channel (either via Hub MCP `ops_execute_action` `release_rollout` — included in Hub MCP `ops_execute_action` allowed `action_kind` enum too — since Hub owns release job state; W4 `ops_remediate` off-Hub simply forwards to Hub MCP `ops_execute_action` for all action kinds except local-only non-node actions — simplest uniform rule: **all `ops_remediate` actions on off-Hub node forward to Hub MCP `ops_execute_action` when Hub reachable**, except `hygiene_temp_cleanup`/`retention_quarantine_apply` which are explicitly `target_scope: 'local'` node-local actions and execute on local node via local `opsRuntime`!). **Rule clarified for builder:**
  - `hygiene_temp_cleanup`, `retention_quarantine_apply` = **local filesystem scope** (`scope: 'local_fs'`): `ops_remediate` executes via LOCAL `LifecycleManager`/quarantine helper on the node running `ops_remediate`, never forwarded to Hub (W5 explicitly cleans local node's storage; W5 schedules run on the node whose filesystem is being cleaned — run W5 separately on each node or target local Mac).
  - `restart_managed_node_service`, `hub_cache_warm`, `release_rollout`, `hub_service_restart` = **Hub control-plane scope** (`scope: 'hub_control'`): off-Hub `ops_remediate` forwards to Hub MCP `ops_execute_action` (Hub has peer tokens, `DeploymentProfileStore`, Hub release cache and updater). On Hub itself these execute via Hub-local services. Policy is evaluated locally for routing preview AND authoritatively on Hub inside execution.
- **Approval verification before forwarding from Mac:** in Hub-client mode, for `require_approval` actions, Mac's `ops_remediate` verifies Mac-local `stateStore.getWorkflowRun(workflowRunId)` stage `approval_node_id` has `status === 'succeeded' && approvalDecision?.status === 'approved'` (via `workflowRunId` from tool `callContext.parentRunId` and `inputMappings` ensuring `exec` depends on the `approval` node so `approval` stage is terminal succeeded). It then sends `human_approval` envelope (with matching `action_hash`) to Hub MCP `ops_execute_action`; Hub validates hash match and policy (`auto` runs anyway, `blocked` always denied, `require_approval` runs with `human_approval` present). On Hub-local runs Mac check is skipped and Hub checks Hub-local `stateStore` approval stage when `scope: 'local'` workflow approval applies (or `human_approval` via same rule).

- **DAG (all `condition` gates + non-converging branches; main chain depends ONLY on non-skipped `condition` nodes which are `succeeded`):**
  1. `dry_plan` (`worker_tool`, `ops_release_dry_run`, `dependsOn: []`, `inputMappings: { target_tag: '$input.target_tag', target_nodes: '$input.target_nodes' }`) — stage output `stats` has `plan_ok` (bool), `canary_list` (0 or 1 element array), `remaining_node_ids` (array), `target_tag_resolved` (string), `plan_summary`, `skipped_summary`, `eligible_count`.
  2. `cond_plan_ok` (`condition`, `dependsOn: ['dry_plan']`, `conditionExpression: '$node.dry_plan.stats.plan_ok == true && $node.dry_plan.stats.eligible_count >= 1'`).
     - `'false'` edge → `plan_empty_report` (schema-valid report/`artifact` node, `dependsOn: ['cond_plan_ok']`, edge `{ from: 'cond_plan_ok', to: 'plan_empty_report', condition: 'false' }`) — terminal branch.
     - `'true'` edge → `approve_phase1` (`approval`, `dependsOn: ['cond_plan_ok']`, `approverPolicy: 'release_manager'`, edge `{ from: 'cond_plan_ok', to: 'approve_phase1', condition: 'true' }`, `inputMappings` mapping plan summary/canary/remaining/skip details from `$node.dry_plan.stats.*`).
  3. `exec_phase1` (`worker_tool`, `ops_remediate`, `dependsOn: ['approve_phase1']`, `toolArgs: { action_kind: 'release_rollout', step_key: 'w4_phase1', approval_node_id: 'approve_phase1' }`, `inputMappings: { params: ... }` — `worker_tool` `inputMappings` spread keys into `tool_args` directly (`workflow-coordinator.ts:3789`), so map individual keys: `scope: 'all'`, `target_tag` from `$node.dry_plan.stats.target_tag_resolved`, `target_nodes` from `$node.dry_plan.stats.canary_list` — map with `inputMappings` keys `scope`, `target_tag`, `target_nodes`? Careful: static `toolArgs` has `action_kind`, `step_key`, `approval_node_id` while `params` object needs nested `{ scope, target_tag, target_nodes }`. `inputMappings` value can map a whole upstream object field: include `release_params_phase1` and `release_params_remaining` prebuilt objects inside `ops_release_dry_run` `stats` (`stats.phase1_release_params = { scope: 'all', target_tag: ..., target_nodes: [...] }`, `stats.remaining_release_params = { scope: 'nodes', target_tag: ..., target_nodes: [...] }`)! Then `inputMappings: { params: '$node.dry_plan.stats.phase1_release_params' }` cleanly maps a ready object — zero nested path syntax needed. Use this pattern everywhere `params` object is passed.)
  4. `cond_canary_ok` (`condition`, `dependsOn: ['exec_phase1']`, `conditionExpression: '$node.exec_phase1.stats.verified == true'`):
     - `'false'` edge → `canary_fail_report` (report/`artifact` node, `dependsOn: ['cond_canary_ok']`, edge `'false'`, `inputMappings` from `exec_phase1.stats.verification`) — terminal failure branch, remaining nodes never run.
     - `'true'` edge continues via `cond_manual_promote` (`condition`, `dependsOn: ['cond_canary_ok']`, `conditionExpression: '$input.promote_remaining != "after_canary"'` — use single quotes `'after_canary'`? `evaluateWorkflowConditionExpression` regex only forbids `;{}()[]\` and backtick, quotes allowed; use double quotes `"after_canary"` inside JSON string consistently, builder tests expression with real evaluator in unit test before publishing templates!).
  5. Two non-converging terminal promote branches:
     - Manual promote (`cond_manual_promote` → edge `'true'` → `approve_remaining` (`approval`, `approverPolicy: 'release_manager'`, `dependsOn: ['cond_manual_promote']`, `inputMappings` from `dry_plan.stats`)) → `exec_remaining` (`worker_tool`, `ops_remediate`, `dependsOn: ['approve_remaining']`, `toolArgs: { action_kind: 'release_rollout', step_key: 'w4_remaining_manual', approval_node_id: 'approve_remaining' }`, `inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' }`) → `report_manual` (report node, `dependsOn: ['exec_remaining']`).
     - After-canary promote (`cond_after_canary_promote` (`$input.promote_remaining == "after_canary"`, `dependsOn: ['cond_canary_ok']`) → edge `'true'` → `exec_remaining_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_after_canary_promote']`, `toolArgs: { action_kind: 'release_rollout', step_key: 'w4_remaining_auto', approval_node_id: 'approve_phase1' }`, `inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' }`) → `report_auto` (`dependsOn: ['exec_remaining_auto']`)).
       - For `exec_remaining_auto` under `require_approval` `release_rollout`: `ops_remediate` verifies `approve_phase1` approved AND `params` match operator pre-authorized auto-promotion intent — enforce by adding `approved_scope_mode` check: `ops_release_dry_run` includes `promote_remaining` in `phase1` approval review inputs, and Hub `ops_execute_action` / local `isWorkflowStageApproved` accepts `approval_node_id: 'approve_phase1'` for `after_canary` ONLY when workflow `input.promote_remaining === 'after_canary'` (verify via reading run `inputs.promote_remaining` from `stateStore.getWorkflowRun(workflowRunId).inputs.promote_remaining` — persisted and immutable run input, not LLM arg!). For `manual` mode `exec_remaining` has its own `approve_remaining` stage approved check. This makes approval scope enforcement exact and persisted.

### 7.7 W5 `ops.system-hygiene` — 系统文件与运行状态隔离维护（每日）
- **Schedule (created `enabled: false`):** `name: 'Ops 每日系统隔离清理'`, `target_kind: 'workflow'`, `target_id: 'ops.system-hygiene'`, `trigger_kind: 'cron'`, `cron_expr: '40 3 * * *'`, `timezone` set to operator local timezone on creation (default `'Asia/Shanghai'` on Mac/Hub config or omit to use scheduler default — verify field name/timezone default in `schedule-repository.ts`), `preflight_tool: 'ops_hygiene_preflight'`, `overlap_policy: 'skip'`, `misfire_policy: 'skip_stale'`, `max_daily_runs: 4`, `daily_token_budget: 100000`.
- **Inputs:** `{}`.
- **Independent per-action sequential subsections (no cross-action merge into shared exec node):** because each action's branches end in non-converging branch nodes, chaining two actions linearly requires care: `temp` branches must NOT feed `ret` stages via `dependsOn` on branch nodes. Instead use two independent parallel branch trees starting from common always-run root stages (`plan_clean`, `review_scope`)? Each action's branch trees run in parallel under `maxParallel` with their own terminal reports — independent branches CAN run concurrently safely because `hygiene_temp_cleanup` (sandbox/orphan temp dirs) and `retention_quarantine_apply` (expired outputs/logs) touch disjoint categories governed by separate services; set `maxParallel: 2` and enforce ledger per-action-kind concurrency guard so two same-kind executions cannot overlap. Both branch trees depend ONLY on common never-skipped root nodes (`plan_clean`), never on each other. This completely avoids cross-tree join/skip issues.
  - Root:
    - `plan_clean` (`worker_tool`, `ops_hygiene_plan`, `dependsOn: []`) → returns `{ temp_items, temp_bytes, retention_items, retention_bytes, ... }`.
  - Subtree A (`hygiene_temp_cleanup`), rooted on `plan_clean`:
    - `temp_policy` (`worker_tool`, `ops_policy_evaluate`, `dependsOn: ['plan_clean']`, static `toolArgs: { action_kind: 'hygiene_temp_cleanup' }`, `inputMappings: { preview: '$node.plan_clean.stats.temp_preview' }`).
    - Three `condition` nodes `dependsOn: ['temp_policy']` with exact `conditionExpression`: `cond_temp_noop` = `$node.temp_policy.stats.empty == true || $node.temp_policy.stats.decision == 'blocked'`; `cond_temp_auto` = `$node.temp_policy.stats.decision == 'auto' && $node.temp_policy.stats.empty != true`; `cond_temp_manual` = `$node.temp_policy.stats.decision == 'require_approval' && $node.temp_policy.stats.empty != true` (single-quoted literals inside expression are accepted by `parseConditionAtom`).
    - Three non-converging leaves of Subtree A:
      - `temp_noop_report` (`artifact` with `artifactName: 'ops-hygiene-report'`, `dependsOn: ['cond_temp_noop']`, edge `{ from: 'cond_temp_noop', to: 'temp_noop_report', condition: 'true' }`).
      - `exec_temp_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_temp_auto']`, edge `{ from: 'cond_temp_auto', to: 'exec_temp_auto', condition: 'true' }`, static `toolArgs: { action_kind: 'hygiene_temp_cleanup', step_key: 'w5_temp' }`, `inputMappings: { params: '$node.plan_clean.stats.temp_apply_params' }`) → `temp_auto_report` (`artifact` with `artifactName: 'ops-hygiene-report'`, `dependsOn: ['exec_temp_auto']`, `inputMappings: { result: '$node.exec_temp_auto.stats.result', verification: '$node.exec_temp_auto.stats.verification' }`).
      - `temp_human_gate` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['cond_temp_manual']`, edge `{ from: 'cond_temp_manual', to: 'temp_human_gate', condition: 'true' }`, `inputMappings: { reasons: '$node.temp_policy.stats.reasons', preview: '$node.plan_clean.stats.temp_preview' }`) → `exec_temp_manual` (`worker_tool`, `ops_remediate`, `dependsOn: ['temp_human_gate']`, static `toolArgs: { action_kind: 'hygiene_temp_cleanup', step_key: 'w5_temp', approval_node_id: 'temp_human_gate' }`, `inputMappings: { params: '$node.plan_clean.stats.temp_apply_params' }`) → `temp_manual_report` (`artifact` with `artifactName: 'ops-hygiene-report'`, `dependsOn: ['exec_temp_manual']`, `inputMappings` same shape as `temp_auto_report`).

  - **Subtree B (`retention_quarantine_apply`), rooted ONLY on `plan_clean` (independent of Subtree A):**
    - `ret_policy` (`worker_tool`, `ops_policy_evaluate`, static `toolArgs: { action_kind: 'retention_quarantine_apply' }`, `dependsOn: ['plan_clean']`, `inputMappings: { preview: '$node.plan_clean.stats.retention_preview' }`).
    - Three `condition` nodes `dependsOn: ['ret_policy']` (`cond_ret_noop` = `$node.ret_policy.stats.empty == true || $node.ret_policy.stats.decision == 'blocked'`, `cond_ret_auto` = `$node.ret_policy.stats.decision == 'auto' && $node.ret_policy.stats.empty != true`, `cond_ret_manual` = `$node.ret_policy.stats.decision == 'require_approval' && $node.ret_policy.stats.empty != true`).
    - Three non-converging leaves with explicit fields:
      - `ret_noop_report` (`artifact` `artifactName: 'ops-hygiene-retention-noop'`, `dependsOn: ['cond_ret_noop']`, edge `{ from: 'cond_ret_noop', to: 'ret_noop_report', condition: 'true' }`).
      - `exec_ret_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_ret_auto']`, edge `{ from: 'cond_ret_auto', to: 'exec_ret_auto', condition: 'true' }`, static `toolArgs: { action_kind: 'retention_quarantine_apply', step_key: 'w5_retention' }`, `inputMappings: { params: '$node.plan_clean.stats.retention_apply_params' }`) → `ret_auto_report` (`artifact` `artifactName: 'ops-hygiene-retention-report'`, `dependsOn: ['exec_ret_auto']`, `inputMappings` same shape as `temp_auto_report` with `ret_auto` ids).
      - `ret_human_gate` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['cond_ret_manual']`, edge `{ from: 'cond_ret_manual', to: 'ret_human_gate', condition: 'true' }`, `inputMappings` mapping `reasons` from `$node.ret_policy.stats.reasons` and `preview` from `$node.plan_clean.stats.retention_preview`) → `exec_ret_manual` (`worker_tool`, `ops_remediate`, `dependsOn: ['ret_human_gate']`, static `toolArgs: { action_kind: 'retention_quarantine_apply', step_key: 'w5_retention', approval_node_id: 'ret_human_gate' }`, `inputMappings: { params: '$node.plan_clean.stats.retention_apply_params' }`) → `ret_manual_report` (`artifact` `artifactName: 'ops-hygiene-retention-report'`, `dependsOn: ['exec_ret_manual']`).
  - Set workflow `maxParallel: 4` so independent branches fan out cleanly. Each leaf ends without downstream merges, so run finishes `succeeded` with unselected leaves `skipped`.

## 8. REST API, Dashboard & CLI Surface (Minimal, Reusing Existing Patterns)

### 8.1 REST API (in `dispatcher/web/routes/`, mounted in server route chain)
Follow existing auth (`apiPrincipal` / master token Bearer, tenant checks; platform operator only for autonomy config writes — non-platform tenants cannot edit global fleet autonomy policy):
- `GET /api/ops/autonomy` → effective config + validation status + circuit breaker states + `hub_configured` boolean (never secret).
- `PUT /api/ops/autonomy` → validates strict `OpsAutonomyConfigSchema` (including hard-floor enums and numeric ceilings; rejects attempts to set hard-floor `auto: true` with 400 `ops_autonomy_hard_floor`), atomic YAML write (`0600`), audit event.
- `GET /api/ops/autonomy/ledger?limit=50&action_kind=...` → recent ledger entries summary.
- `GET /api/ops/hub-connection` → `{ configured, hub_url, hub_node_id, token_env, has_token_file, healthy? }`.
- `PUT /api/ops/hub-connection` → `{ hub_url, hub_node_id?, token_env?, token? }`; if `token` provided, write `0600` `~/.kestreldock/secrets/hub-token` and set `token_file` in `ops-hub.yaml` (`0600`); never echo token back. Runs handshake test and returns result.
- `POST /api/ops/hub-connection/test` → tests configured or draft connection, returns handshake info.

### 8.2 Dashboard UI
- In `ops-assistant` detail/config view (`AgentsWorkbench.tsx` / `AgentConfigForm.tsx`): standard system overlay fields (Soul edit/reset, model override, `allowed_workflows` read-only chips showing the 5 exclusive workflows, enabled toggle). Add link button「运维策略与连接」to ops settings panel.
- Ops settings panel (place under `节点与运维` workbench as a new sub-tab `运维自动化` or a card in Fleet settings — choose `节点与运维` new sub-tab `运维自动化` so it is discoverable next to existing fleet/upgrade controls):
  - Hub 连接卡片: URL, Hub node id, token env name or write-only token input (shows configured mask), 「测试连接」 button.
  - 自治白名单开关与限额卡片: toggles + bounded numeric inputs for the 3 default auto actions (`hygiene_temp_cleanup`, `retention_quarantine_apply`, `restart_managed_node_service`), hard-floor read-only badges for approval-only actions, circuit breaker status banner (red/amber when open with `open_until`).
  - 专属工作流与定时卡片: links/runs for the 5 workflows + list of the 3 Ops schedules with enable/disable switch (calls existing schedule API `PATCH` enabled) and last run status.
  - 最近自治执行记录 table: time, action kind, target node, decision (`auto`/`require_approval`), status, verified result summary.

### 8.3 CLI (small addition, consistent with `kdk fleet`)
Add `kdk ops` subcommand (`dispatcher/cli/index.ts`): `kdk ops status` (fleet overview via same service, JSON option), `kdk ops autonomy` (show effective policy & circuit state), `kdk ops ledger [--limit n]` (recent entries). No `kdk hub` alias invention — document clearly in help.

## 9. Security, Concurrency & Failure Invariants

1. **Protected target enforcement twice:** at `evaluateOpsActionAutonomy` AND inside `ops_remediate` execution immediately before calling the action primitive. Protected list includes `managed === false`, `purpose === 'development'`, `deploy_enabled === false`, Hub node id (for node-service auto-restart), and any node not in Hub's live registered node list (stale LLM node ids rejected).
2. **Model never controls execution target or approval flag:** workflow execution stages bind `node_id`/`target_nodes` from validated workflow inputs or deterministic plan output (`canary_node_id`), never free-text model output. Approval is verified from persisted workflow approval state (`opsRuntime.getWorkflowApprovalStatus`), never from tool args like `{ approved: true }`.
3. **Secrets hygiene:** Hub token loaded from env or `0600` file into memory, registered with `registerSecretForRedaction` (existing helper in `node-federation.ts:1254` — reuse `registerSecretForRedaction` from `secret-hygiene.ts`) so any incidental logs redact it. Config GET endpoints return only `has_token`/`token_env` name. `ops-hub.yaml` never included in prompt context.
4. **No new Dispatcher inside tools:** `opsRuntime` and `OpsHubClient` use injected services or bounded HTTP/MCP client with explicit timeouts (≤5s probes, ≤30s control calls, cancellation `signal` propagated). Off-Hub MCP client reuses connection/session within one tool call with `finally` close so no socket leaks.
5. **Process restart safety:** `restart_managed_node_service` uses existing `nodeFederation.restartNode` (remote gateway exits 42 after returning 202, supervisor restarts it). It never restarts the process executing `ops_remediate` (guard `target_node_id !== opsRuntime.localNodeId` for auto-restart — on a local process crash there is no one to restart it anyway; local restart belongs only to human-approved `hub_service_restart` via detached delayed script).
6. **Failure handling in preflight:** `ops_fleet_preflight` returns tool `ok: true` + `should_wake: true` when observation finds unhealthy nodes; returns `ok: false` (causing scheduler `shouldWake: false` with logged preflight error) ONLY when the preflight machinery itself failed (e.g. Hub unreachable so fleet registry unreadable — wait: Hub unreachable IS the most important Hub outage to alert on! Handle carefully: if local node is Hub, Hub local check works; if off-Hub and Hub `8790` is unreachable, that is an **observed Hub outage**, not a preflight crash! So preflight MUST catch Hub connection errors and return `ok: true, should_wake: true, payload: { hub_unreachable: true }` so the Ops Agent wakes and alerts the user! Only return `ok: false` for malformed local config/bug exceptions where `should_wake` still defaults to `true` on next tick? Note scheduler treats `ok:false` as `shouldWake:false` and counts failure streak into circuit breaker (`max_consecutive_failures`). To avoid silent outage blindness on repeated preflight crashes, on preflight internal exception return `ok: true, should_wake: true` for first occurrence and only backoff via cursor `consecutive_preflight_errors` — simplest: never throw/return `ok:false` from `ops_fleet_preflight` except schema misuse by developer; catch all runtime errors into `payload.errors` with `should_wake: true` if novel, else `should_wake: false` with cursor dedupe. Specify this explicitly in test.)

## 10. Testing & Acceptance Plan

### Unit & Integration tests (all added to `SECURITY_TEST_FILES` in `scripts/run-tests.mjs`)
1. `tests/unit/ops-autonomy-policy.test.ts`:
   - Protected target cases: `mac-m5` (`managed:false`, `purpose:'development'`, `deploy_enabled:false`) → `blocked` even when config `auto:true`; Hub target → `blocked` for `restart_managed_node_service`.
   - Hard floors: `release_rollout`, `hub_service_restart`, `set_role_concurrency_limit` → `require_approval` even if config YAML forged with `auto:true` (schema load falls back to safe config or schema rejects).
   - Strict anomaly gates for restart: 2 failures → `require_approval`; 3 failures spanning 179s → `require_approval`; 3 failures ≥180s + cooldown clear + 0 prior in 24h → `auto`; 3 prior in 24h → `require_approval`; cooldown active → `require_approval`.
   - Circuit breaker: 2 trailing `failed` ledger rows within window → `circuit_open` `require_approval`; a newer `succeeded` row resets trailing streak.
   - Cleanup caps: 51 items or >5 GiB → `require_approval`.
2. `tests/integration/ops-autonomy-ledger.test.ts`:
   - Migration adds tables/indexes cleanly on fresh and existing SQLite DB (PRAGMA check idempotent on double open).
   - Concurrent `ops_remediate` claims on same pending ledger row → exactly one transitions to `executing`.
3. `tests/unit/ops-fleet-tools.test.ts` (mock `opsRuntime`):
   - `ops_fleet_preflight`: all healthy + unchanged signature → `ok:true, stats.should_wake === false`; node newly offline → `ok:true, stats.should_wake === true`; Hub fetch throws (Hub down) → `ok:true, stats.should_wake === true` with `stats.payload.hub_unreachable`; `stats.cursor_updates` advances AND integration test proves real `AgentScheduleService` persists cursor and does NOT wake on second unchanged run (with `_memory` received by preflight tool and `stats` fallback fields read).
  - Deterministic tool output passes `schemas/tool-runner-result.json` ajv validation (`tool, ok, summary, stats, artifacts` only) AND workflow `$node.<id>.stats.*` mappings resolve in real `WorkflowCoordinator` run (catches field-stripping regressions).
  - Sandbox quarantine hygiene: creates fake old sandbox dirs (>24h), recent dirs, symlink and active-run dirs in temp tmpdir; `planSandboxQuarantineCleanup` + `applySandboxQuarantineCleanup` moves ONLY eligible old real dirs into quarantine root via rename with valid manifest, active/symlink/recent untouched; `restoreSandboxQuarantineJob` restores exact contents; no `fs.rm` permanent deletion path invoked.
  - Hub MCP contract: `ops_fleet_snapshot` / `ops_hub_cache_audit` / `ops_execute_action` registered and in `MCP_TOOL_GROUPS.ops`; `ops_execute_action` requires Bearer auth, hard-blocks `blocked` targets even with forged `human_approval`, accepts `require_approval` with matching `action_hash` `human_approval`, rejects mismatched `action_hash`.
   - `ops_remediate` rejects forged approval (passes `approved:true` in params with no workflow approval state) when decision is `require_approval` and never calls `restartNode` / release updater.
   - `restart_managed_node_service` re-probes and refuses auto path when node recovered to healthy before execution (anti-flap).
4. `tests/integration/ops-agent-and-tools.test.ts`:
   - `ops-assistant` registered with `chat_exposure:'assistant'`, not default agent, protected from delete/hide (API 403/400 as with `general-assistant`), overlay update/reset works, `ops` group enabled does not put `ops-assistant` in `subagent` list.
   - `generic-agent` mounts `ops_*` read tools and `invoke_workflow` ONLY for `ops-assistant` / `ops/operator` context; `general-assistant` tool list unchanged (explicit regression assertion that no `ops_` tools leaked into `general-assistant`).
   - `DETERMINISTIC_TOOL_PERMISSIONS` tiers + `general/tool_runner` `role.yaml` tools allowlist contain every new deterministic tool (guards admission regressions).
5. `tests/integration/ops-workflows.test.ts` (real `WorkflowCoordinator` on isolated temp `StateStore`, fake `opsRuntime` recording calls):
   - Seed/ensure function is idempotent (running twice does not create duplicate versions or overwrite modified active version) and creates 3 schedules `enabled:false`.
   - W1: preflight unchanged path never invokes workflow (`AgentScheduleService` with `preflightTool: 'ops_fleet_preflight'` returning `stats.should_wake:false` → 0 workflow runs, 0 LLM dispatches); changed path writes report and skips remediation when no critical counters set; W1 simulated `stats.counts.newly_offline_managed_count = 1` (with auto-eligible offender) runs `cond_has_critical` `true` branch and `exec_rem_auto` executes once (remediation branch reachability asserted). Template publish test runs real workflow validation/publish on all 5 JSON files asserting zero missing `approverPolicy` or schema errors.
   - W3 non-converging branch test (NO subworkflow call to W3 used in W1 — W1 critical auto/manual flows verified inline including native W1 `approval` pause/resume):
     - Auto eligible node (`managed:true` anomaly met): workflow completes `succeeded` **without pausing at `approval`**, `ops_remediate` called exactly once, `restartNode` mock called once.
     - Require-approval case (cooldown active or non-whitelisted action): workflow pauses `awaiting_approval`; no execution called; reject → finishes without executing; fresh run + approve → `ops_remediate` called exactly once (verifies branch merge semantics empirically).
   - W4: always passes through Hub/fleet approval node(s); `canary` runs before remaining and remaining blocked when `cond_canary_ok` is `false` (`exec_phase1.stats.verified == false`); `mac-m5` never in executable target list.
   - W5: both subtrees rooted on `plan_clean` run independently (auto subtree completes while other subtree waits at `approval` without skipping any sibling branch); quarantine path called, never purge; over-cap run pauses for approval.

### Gates before operator sign-off
- TDD red-green for each new module.
- `npm run typecheck`, `npm test`, `npm run test:security`, `git diff --check` all exit 0.
- Live `mac-m5` acceptance (non-managed):
  - Connect `ops-hub.yaml` to real Hub (`http://100.104.252.87:8790` via `token_file` `0600` or env), run `ops-assistant` chat asking「当前 KDK 网络有哪些在线节点，Hub 状态怎么样」→ answer lists real Hub peers (`gcp-us`, `nanjing-vps`, `shanghai-vps`, `tokyo-vps`, plus `mac-m5` and offline `allen-laptop` accurately) and explicitly identifies Hub `kdk-hub`; zero `Unknown command: hub` errors; no subagent shell delegation needed for basic overview.
  - Enable `ops-fleet-patrol` schedule briefly with short interval or manual `trigger_schedule` to observe 1 skipped (`should_wake:false`, zero LLM tokens) and 1 simulated wake run, then restore schedule to operator-chosen state; clean all test chat threads/artifacts.

## 11. Delivery Slices (Implementation Order for Writing Plans)

- **Slice 1 — Data & Policy Foundation:** `ops_autonomy_ledger` + circuit table migration & repository; `ops-autonomy.yaml` and `ops-hub.yaml` config schemas/loader with fail-closed defaults and secret redaction; `evaluateOpsActionAutonomy`; `OpsHubClient` (Hub MCP `list_nodes` client + handshake + local-direct mode).
- **Slice 2 — Deterministic Tools & Autonomy Execution:** `opsRuntime` hook wiring; §5.1 deterministic tools (`ops_fleet_snapshot`, `ops_fleet_preflight`, `ops_hygiene_preflight`, `ops_node_diagnostics`, `ops_hygiene_plan`, `ops_hub_cache_audit`, `ops_release_dry_run`, `ops_policy_evaluate`, `ops_remediate` with closed action kinds `hygiene_temp_cleanup`, `retention_quarantine_apply`, `restart_managed_node_service`, `hub_cache_warm` + approval-floor actions); policy tier & `tool_runner` allowlist updates.
- **Slice 3 — Role, System Agent & Read Chat Tools:** `roles/ops/operator` + `ops` group enable + `ops/deployer` SOUL cleanup; `ops-assistant` system overlay integration (`isSystemOverlayAgentId`, registry special cases, frontend built-in overlay handling); `opsQuery` hook + `generic-agent.ts` read-only tools mounting (strictly isolated to ops role).
- **Slice 4 — Five Exclusive Workflows & Default Schedules:** workflow JSON templates in `workflows/ops/`; idempotent `ensureOpsBuiltinAssets()` daemon bootstrap (disabled-by-default schedules); W3 branch-merge semantics proven by integration test before authoring dependent W1/W2/W5 patterns.
- **Slice 5 — REST, Dashboard & CLI + Live Acceptance:** §8 endpoints, `节点与运维 → 运维自动化` panel, `ops-assistant` config view integration, `kdk ops` commands; full test gates + live Mac↔Hub acceptance.
- **Independent hardening (can land in Slice 2 or separate commit):** `X-KestrelDock-Via` append & `X-KestrelDock-Hop` increment propagation in `node-federation.ts` federation calls (inbound request context carrying hop/via into outgoing RPCs; keep HTTP 508 check). Only implement if clean context propagation is available without broad signature churn; otherwise keep as separate tracked follow-up PR to avoid mixing P44 scope.

## 12. Reference Code Entry Points (Verified During Research)
- `dispatcher/adapters/generic-agent.ts:224-416` (tool mounting), `:780+` (tool dispatch)
- `dispatcher/core/types.ts:1207-1215` (`ExecutionContext` runtime hooks pattern)
- `dispatcher/core/dispatcher/task-execution-engine.ts:2204-2237` (`deploymentAuthorization` and `runDeterministicTool` wiring), `:2555-2564` (`generic_agent` context hooks wiring)
- `dispatcher/adapters/tool-worker.ts:291-308` (`runDeterministicTool` options & tier assertion), `:545-555` (`ops_*` switch cases)
- `dispatcher/core/policy.ts:25-70` (`DETERMINISTIC_TOOL_PERMISSIONS` and `assertToolPermission`)
- `dispatcher/core/operation-runbooks.ts` (read-only runbooks & role concurrency proposal execution)
- `dispatcher/core/agent-scheduler.ts:557-666` (preflight semantics, `should_wake`, `cursor_updates`), `:943-973` (workflow schedule execution & `awaiting_approval` handling)
- `dispatcher/core/workflow-coordinator.ts:3778-3805` (`worker_tool` → `general/tool_runner` dispatch), `workflow-platform-hook.ts:32-41` (9 node kinds)
- `dispatcher/core/node-federation.ts:1299-1340` (`restartNode` via `/ops/restart` exit 42), `:1247-1260` (`resolveAuthHeaders`), `:1739` (`probeAllNodes` flat probe)
- `dispatcher/core/agent-registry.ts:106-169` (`AgentDefinitionSchema`), `:558-687` (`computeBaseSystemDefinition`, `reload` overlay loop), `:890-908`, `:1196`
- `dispatcher/core/agent-effective-config.ts:30-32` (`isSystemOverlayAgentId`)
- `docs/dev/roadmap.md` §11z (`P44`)

## 13. Approved Implementation Addenda & Trust Model Notes (Post-Review)

Addenda recorded during the final whole-branch review and the pre-merge
hardening wave (single commit on `feat/p44-fleet-ops`, 2026-12-28). They
amend/extend the design decisions in §5–§10 where implementation reality
diverged from or went beyond the early draft.

1. **`human_approval` envelope trust model.** The Hub MCP `ops_execute_action`
   requires a Bearer operator credential (`resolveOpsHubToken`, `0600`
   token file or env). On the Mac (fleet client), `opsRuntime` verifies the
   locally persisted workflow approval stage — `status: succeeded`,
   `approvalStatus: approved` — and checks `approvalContext.reviewInputs`
   target coverage (restart: `target_node_id` equals the request target,
   fail closed when unbound; nodes-scope release rollout: every requested
   `target_nodes` id is included) BEFORE attaching the envelope, and the
   envelope's `action_hash` is sha256 over canonical JSON of the exact
   request `{ action_kind, target_node_id, params }`. The Hub then
   re-evaluates its own autonomy policy fresh on every call: `blocked` is
   never overridable, `auto` needs no envelope, `require_approval` needs a
   matching-hash envelope. The spec explicitly accepts envelope assertion
   by the Bearer-authenticated operator channel — the same trust level as
   the REST `confirm: true` path (an operator who can mint an envelope can
   equivalently confirm over REST; the envelope adds hash-binding of the
   exact request, not new authority).

2. **`ops` group `enabled: true` default posture.** `ops/deployer` is now
   enabled by default, still at `permission_tier: deploy` with its fixed
   tool set and deployment-profile eligibility. The operator can disable
   the whole group via overrides `groups: { ops: false }`, which blocks
   all roles in the group.

3. **`ops-assistant` posture.** `delegation_enabled: false` (safer than the
   early draft `true`), `mcp_tools: []`, and the five shipped workflow IDs
   are exactly `ops.fleet-patrol`, `ops.hub-guardian`, `ops.node-remediate`,
   `ops.release-rollout-supervisor`, `ops.system-hygiene`.

4. **Engine additions made for these workflows:** nested `resolvePathValue`
   walker (flat-key precedence over nested paths), `inputSchema.default`
   population (optional fields only), `localOnly: true` node pin (forces
   coordinator-local execution, ignoring remote placement tie-break),
   `approveWorkflowStage` preserving `approvalContext.reviewInputs`
   post-decision for audit & scope checks, and preflight `_memory` +
   `stats` fallback inputs.

5. **Final review hardening (pre-merge wave):** stale `executing` ledger
   reaper at `dispatcher.init()` `shouldRecover` (60-minute threshold,
   only `executing` rows, redacted `ops_stale_executing_reaped` marker so
   retried idempotency keys reopen instead of faulting
   `ops_remediate_in_progress` forever); execution `max_bytes`/`max_items`
   clamped to the configured `ops-autonomy.yaml` per-run caps; idempotency
   identity check (action kind + target node + canonical params, ignoring
   only volatile `offline_seconds`/`consecutive_probe_failures`) rejecting
   key reuse with `ops_idempotency_mismatch`; approval target coverage on
   BOTH the workflow-stage path and the Hub-client envelope path
   (`ops_approval_scope_mismatch`, fail closed); snapshot `view` field
   (`local_direct` | `hub_client`) distinguishing transport mode; strict
   `kdk ops ledger --limit` integer parsing. P44.5 Via/Hop propagation
   remains open as the tracked follow-up.
