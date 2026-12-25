# Explicit Worker Inference Modes Design

**Date:** 2026-12-24
**Status:** Approved
**Scope:** Worker configuration, readiness evidence, federation, `(node, worker)` placement, and Dashboard

## Intent

Make inference ownership explicit instead of inferring model requirements from whether a Worker is built-in or external. Operators should be able to distinguish KDK-managed inference, an external CLI attached to a local Backend, and an external CLI using its own cloud account/subscription. Placement must use those distinctions without weakening Role policy or treating zero-token CLI checks as proof of inference.

## Goals

- Represent three operator-visible inference modes for external CLI Workers.
- Keep built-in `pi_worker` and `generic_agent` on KDK-managed Backend bindings, whose locality may be local or cloud.
- Associate a direct local-model CLI with an existing KDK Backend and model for health, capability, and placement decisions.
- Keep self-managed cloud/subscription CLIs eligible when unrelated node Backends are unavailable.
- Require real external-CLI execution evidence before calling its end-to-end inference `verified`.
- Expose mode-specific configuration and understandable readiness in the existing Dashboard Worker editor.
- Preserve existing Role allowlists, default Workers, explicit Worker pins, data policy, and legacy configuration compatibility.

## Non-goals and anti-goals

- Do not require every external CLI to use the KDK loopback proxy.
- Do not describe built-in `pi_worker` as local-only; P22 already supports local and cloud Backends through the node-managed router.
- Do not treat `network_policy=local_only` alone as proof that a CLI uses a particular local model.
- Do not treat executable/authentication/ACP checks (L1/L2) as proof of a successful inference response.
- Do not invent a Backend/model association for an existing unclassified local CLI.
- Do not add arbitrary caller-selected Backend or API-key overrides.
- Do not redesign the scheduler into additional queue classes in this increment. The existing `model` queue remains the general reasoning-Worker concurrency budget; using it does not imply local model ownership. Per-Worker cloud subscription quotas are separate follow-up work.
- Do not change Role fallback, Workflow fulfillment, deployment, or release behavior.

## Current implementation and gaps

- `PiWorkerAdapter.execute()` requires an `InferenceBackend` and `CapabilityBinding` (`dispatcher/adapters/pi-worker.ts`). P22 routing supports both local and cloud Backends through the run-scoped loopback proxy.
- External Worker readiness currently sets `requires_backend` only when `use_node_backend_proxy=true` and the Role has a capability (`dispatcher/core/worker-health.ts`). A direct local-model CLI without the proxy is therefore treated as Backend-independent.
- External Workers that do not require a Backend currently receive `verification_state='verified'` after ordinary readiness checks. L1/L2 prove executable/auth/protocol readiness, not actual inference.
- `ExternalWorkerConfig` already supports `network_policy`, `use_node_backend_proxy`, `auth_check`, protocol, environment, sandbox, and fallback controls. The Dashboard already edits these fields and offers L1/L2 and on-demand L3 tests.
- P27 performs per-`(node, worker)` eligibility and P29 adds verified-worker ranking. These are the correct integration points; no second placement engine is needed.

## Approaches considered

1. **Extend the proxy boolean with more implicit conditions.** Smallest schema change, but transport, inference ownership, and locality remain conflated. Rejected.
2. **Three explicit inference modes.** Add an optional mode and mode-specific Backend/model fields, derive existing dependency/network evidence, and provide a guided Dashboard editor. Selected by the operator because it matches the three actual usage patterns and produces clear placement rules.
3. **Generic independent ownership/locality axes.** More extensible, but exposes more combinations and makes invalid or ambiguous configurations easier to create. Rejected for the primary operator experience.

## Configuration contract

Add an optional external-Worker field:

```yaml
inference_mode: kdk_backend | local_backend | self_managed_cloud
backend: local_primary       # required only for local_backend
model_id: qwen-local         # required only for local_backend
```

The fields are additive to `ExternalWorkerConfig`, its Zod schema, `SaveWorkerInput`, REST input handling, and Dashboard payloads.

### Mode semantics

| Mode | Intended Workers | Model source | Network/locality | Backend requirement |
|---|---|---|---|---|
| `kdk_backend` | Built-in Pi/Generic Agent; compatible proxied external CLI | Role/Agent-resolved KDK CapabilityBinding | Derived from `BackendConfig.is_local` | Required; external CLI uses `use_node_backend_proxy=true` |
| `local_backend` | External CLI directly connected to a local model | Operator-selected existing Backend and model | Must be `local_only`; Backend must have `is_local=true` | Required, even when `use_node_backend_proxy=false` |
| `self_managed_cloud` | CLI with its own subscription, OAuth login, or cloud API credential | CLI-owned account/configuration | Must be `allow_egress` | Not required |

For `local_backend`, the Backend/model association is the operator-declared execution contract. KDK checks that Backend/model and separately checks the CLI. The CLI's own endpoint/configuration must target the same local model. For non-ACP CLIs this association remains operator-declared; KDK does not infer identity by parsing fragile endpoint environment strings. For ACP CLIs, model metadata from the existing cached L2 handshake is evaluated during readiness calculation, and a known mismatch rejects the Worker. Saving performs static validation only and does not trigger extra ACP/model traffic. The loopback proxy remains a transport choice, not the field that defines model ownership.

Built-in Pi/Generic Agent need no new Worker field: their mode is implicitly `kdk_backend`. Their UI explains that local/cloud behavior comes from the resolved Role Backend rather than from the adapter name.

### Validation

- `local_backend` requires an existing Backend and enabled model reference, `BackendConfig.is_local=true`, and `network_policy=local_only`.
- `kdk_backend` on an external CLI requires proxy compatibility and `use_node_backend_proxy=true`; it uses the resolved Role binding rather than duplicate Worker-level Backend fields.
- `self_managed_cloud` rejects Worker-level Backend/model references and requires `allow_egress`.
- Saving a Worker clears relevant auth, circuit, and verification caches through the existing registry invalidation path.
- Role `allowed_workers`, `default_worker`, `data_policy`, and task Worker/network constraints remain authoritative and tighten-only.

## Legacy compatibility

`inference_mode` remains optional. Existing files are not rewritten automatically.

- `use_node_backend_proxy=true` retains `kdk_backend` behavior.
- A proxy-free `allow_egress` Worker retains independent cloud-CLI behavior and may be shown as `self_managed_cloud` through a derived compatibility projection.
- A proxy-free `local_only` Worker without an explicit mode is shown as **unclassified legacy**. It retains legacy placement behavior but does not acquire a Backend/model association or local-model verification badge. The Dashboard prompts the operator to select and validate `local_backend`.
- The correction that L1/L2 alone cannot produce end-to-end `verified` applies to legacy external Workers as well; this is an evidence-integrity fix, not a configuration migration.

Existing REST clients that omit the new fields continue to save and run Workers under the compatibility rules.

## Readiness and verification

Separate three facts that are currently easy to conflate:

1. **CLI readiness:** enabled, executable, environment/auth state, protocol handshake, and closed runtime circuit.
2. **Model readiness:** required only for `kdk_backend` and `local_backend`; uses the effective Backend/model health, enabled state, model catalog, tool support, and P29 inference snapshots.
3. **External execution verification:** established by an on-demand L3 smoke test or a successful real CLI task, with timestamp, source, a default five-minute TTL, and a configurable maximum of fifteen minutes consistent with existing auth-cache bounds.

External CLI L1/L2 readiness without L3/passive success produces `reachable_unverified`, even when its associated model is verified. Built-in model-bound Workers continue to use adapter availability plus P29 model verification. A failed Backend/model or failed CLI check rejects only the affected Worker candidate. The node-level Worker readiness summary also becomes `reachable_unverified` when only unverified external CLIs are available; aggregate execution capacity can remain ready/degraded, so this evidence downgrade does not itself make the node offline or unavailable.

Add only bounded, secret-free fields needed by health and federation:

- effective inference mode, including `unclassified_legacy` where needed;
- effective Backend/model references for `local_backend`;
- external execution `verified_at` and verification source/state;
- existing reason codes, augmented with specific errors such as `worker_backend_unconfigured`, `worker_model_mismatch`, `local_backend_unavailable`, and `worker_inference_unverified`.

`WorkerRegistry.recordRuntimeSuccess()` and successful L3 tests should record execution verification. An `auth_failed`/`quota_exceeded` circuit trip or a failed L3 test revokes it immediately. Ordinary task errors do not automatically revoke prior evidence because they may be prompt-, cancellation-, or task-specific rather than inference failures. Verification is best-effort runtime evidence and may expire or be absent after restart, returning the Worker to `reachable_unverified` without disabling it. Federation sanitizers must whitelist the new fields and preserve legacy peers.

## Placement rules

Use the existing P27/P29 candidate planner and scoring path.

### Hard eligibility

- Apply Role/Agent/task Worker pins, Role allowlists, trust, workspace, tools, evidence freshness, and network policy first.
- `local_only` inference admits only a KDK-managed local Backend or a valid `local_backend` Worker. A self-managed cloud/egress CLI is rejected.
- `kdk_backend` and `local_backend` require their effective Backend/model to be healthy and capable. `self_managed_cloud` ignores unrelated Backend outages.
- When `agent_requirements.backend` or `agent_requirements.model_id` is explicitly present, first use it for Agent selection as today, then carry it into the internal placement requirement snapshot as a hard reasoning-Worker constraint. Only Workers whose effective binding matches remain eligible. Self-managed cloud or unclassified Workers without matching model evidence are rejected rather than silently substituted. A Role's ordinary default CapabilityBinding alone is not promoted to a new hard pin for every external Worker.
- `minWorkerVerification=verified` requires external L3/passive execution evidence in addition to any required model verification. Ordinary routing may use `reachable_unverified` Workers when no strict gate is requested.
- Explicit pins remain fail closed; classification never authorizes an alternate Worker.

Do not reinterpret arbitrary request fields as permission to choose a different Backend. Only the validated `agent_requirements` path gains this additional hard-constraint semantics; direct arbitrary Backend/API-key overrides remain forbidden.

### Interaction with deterministic degradation

Backend/model hard constraints govern primary reasoning-Worker selection. They must not silently select another model, but they also do not inherently disable the existing deterministic `tool_runner` fallback after all eligible reasoning Workers are exhausted.

- If the task/Agent and Workflow policy allow degraded fulfillment (including the existing `allow_partial`/Workflow acceptance contracts), an authorized Role fallback plan may run deterministic tools without the requested model.
- Such a fallback must record the unsatisfied model requirement and degradation reason and produce only `partial` or `context_only` for a model-dependent objective. It must not report that the specified model completed the task.
- If degraded fulfillment is not allowed, placement fails closed with `no_eligible_node`/the explicit model-unavailable reason and does not invoke `tool_runner`.
- A strict Worker pin or non-idempotent mutation guard continues to prohibit fallback where current policy forbids it. Workflow stages still require explicit degraded-input acceptance.

### Ranking

After eligibility, preserve the existing order: explicit/Agent/Role preference, fulfillment capability, verified execution, local/model fit, freshness, capacity, queue/resource pressure, node priority, and deterministic tie-breaking.

The local-model positive ranking applies to both KDK-managed local inference and `local_backend` CLIs. Self-managed cloud Workers receive no local-model bonus. A Backend failure changes only candidates that actually depend on that Backend.

## Dashboard design

Extend the existing Worker editor rather than adding a separate control plane.

- Require an explicit guided choice for every new Worker created through the Dashboard: **KDK-managed model**, **CLI + local Backend**, or **CLI-owned cloud account/subscription**. Editing an unclassified legacy Worker prompts for classification but may retain the legacy mode until confirmed. Direct REST/YAML creation may still omit the field for backward compatibility and then appears as unclassified legacy.
- For KDK-managed external CLI, show the proxy requirement and explain that local/cloud locality comes from the Role binding.
- For local Backend mode, show Backend and model selectors populated from existing configured Backends/models; make network locality read-only as `local_only` and retain any CLI-specific endpoint/environment settings needed by direct execution.
- For self-managed cloud, hide Backend/model selectors, show `allow_egress`, and retain the existing auth/L1/L2/L3 controls.
- Show badges for mode, CLI readiness, model readiness, and external execution verification. Suggested labels: `KDK 托管模型`, `本地 Backend`, `自有云端账号`, `未分类兼容配置`; and `已实测`, `仅预检未验真`, `模型不可用`.
- The built-in Pi card states that it uses KDK-managed Backends and displays native/fallback status separately from model health.
- Saving invalid combinations returns field-specific errors. Existing L3 buttons remain explicit operator actions and never become scheduled background token probes.

## Tests and acceptance

Add focused unit/integration coverage using temporary configuration and fake/local executables:

1. Schema round-trip, defaults, invalid mode/network/Backend combinations, and legacy compatibility.
2. Direct `local_backend` CLI is unavailable when its associated Backend/model is down, even with the proxy disabled.
3. Self-managed cloud CLI remains eligible during an unrelated Backend outage.
4. Local-only tasks reject self-managed cloud; explicit model requirements reject nonmatching or unclassified Workers.
5. L1/L2 yields `reachable_unverified`; L3 and passive real success yield `verified`; runtime failure revokes verification.
6. Strict verification and explicit Worker pins fail closed without substitution.
7. Federation sanitization preserves only bounded non-secret mode/model/evidence fields and handles legacy peers.
8. Dashboard payloads and behavior follow the selected mode; tests assert behavior/API results rather than source-text markers.
9. An unavailable explicit model blocks every nonmatching reasoning Worker; allowed degradation may run only the declared `tool_runner` plan with `partial`/`context_only`, while disallowed degradation performs no tool execution.
10. Existing P20/P22/P25/P27/P29 suites remain green.

Run `npm run typecheck`, `npm run build`, focused suites, `npm run test:runner`, `npm run deploy:test`, `npm run test:security`, `npm test`, and `git diff --check`.

Live acceptance is separately authorized. On an isolated temporary KDK configuration, exercise one proxied CLI, one direct local-Backend CLI, and one self-managed cloud CLI where already available. Verify selected `(node, worker)`, effective model, readiness evidence, Backend-outage behavior, and local-only rejection without changing existing node configuration. No live L3 test should run against a paid/subscription CLI without explicit approval.

## Builder decisions

The builder may choose internal helper names, cache structure, and the smallest compatible UI organization consistent with current code. The builder may not add a second routing engine, auto-migrate ambiguous local CLI configuration, turn L3 into background polling, weaken data policy, or add paid live calls without operator approval.
