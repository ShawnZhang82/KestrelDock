# Models, Multi-Key Pools & External Workers Guide

[English](./models-and-workers.md) | [简体中文](./models-and-workers.zh-CN.md) · [← Documentation Index](../README.md)

KestrelDock separates **model backends** from **workers** and enforces **three-tier readiness (`Node Ready / Tool Ready / Worker Ready`)** so deterministic tools and independent CLIs keep working even when a model endpoint is offline.

## 1. Configuring Model Backends (`~/.kestreldock/backends.yaml`)

User-level model backends live in `~/.kestreldock/backends.yaml` (mode `0600`) and can be managed from the Web Dashboard (**Models & API Keys**) or edited directly.

### Multi-Key Pool & Fallback Example

```yaml
backends:
  nvidia_nim:
    driver: openai_compat
    base_url: https://integrate.api.nvidia.com/v1
    is_local: false
    key_strategy: failover   # failover | round_robin
    api_keys:
      - id: nim-key-1
        api_key_env: NVIDIA_API_KEY_1
        enabled: true
      - id: nim-key-2
        api_key_env: NVIDIA_API_KEY_2
        enabled: true
    models:
      - id: meta/llama-3.3-70b-instruct
        enabled: true
        priority: 1
        supports_tools: true
    probe:
      enabled: true
      interval_seconds: 300
      skip_if_recently_used_sec: 300
      check_tool_calling: true

capability_bindings:
  code_reasoning:
    backend: local_primary
    model_id: Qwen4-35B-A3B
    fallbacks:
      - backend: nvidia_nim
        model_id: meta/llama-3.3-70b-instruct

cloud_role_policy:
  allow_cloud_for_builtin_roles: true
  # vision_inspect roles remain local_only unless explicitly overridden
```

Key behaviors:
- **Never commit raw API keys.** Prefer `api_key_env` or `${ENV_VAR}` interpolation.
- **Two-tier failover:** On HTTP `429` / `401` / `402`, KestrelDock cools down only the failing key and rotates to the next healthy key; if all keys on a backend are unavailable or the model fails, it steps through `fallbacks[]` while strictly honoring the role's `data_policy` (`local_only` tasks never fail over to cloud backends).
- **Quota-safe inference verification:** `ModelProber` validates non-empty output with a dynamic nonce (`kdk_<4hex>`), rejecting empty text, `<think>`-only truncations, and HTML gateway errors. Real successful inference traffic passively refreshes the model's `verified` state and skips redundant active probes during `skip_if_recently_used_sec`.

### CLI Commands for Model Backends

```bash
kdk backends list
kdk backends health
kdk backends probe nvidia_nim
kdk backends model enable nvidia_nim meta/llama-3.3-70b-instruct
kdk backends model disable nvidia_nim meta/llama-3.3-70b-instruct
```

## 2. External CLI & ACP Workers

KestrelDock can invoke external AI CLIs (such as **Claude Code**, **Codex CLI**, **Kimi Code**, **Hermes**, **Gemini CLI**, or custom CLIs) alongside built-in workers (`tool_worker`, `generic_agent`, `pi_worker`, `hybrid_two_stage`).

```bash
# List workers and layered L1/L2/ACP readiness
kdk worker list

# Register an external worker
kdk worker add claude-code --preset claude --protocol cli

# Register an ACP (Agent Client Protocol) stdio JSON-RPC worker
kdk worker add kimi-acp --preset kimi --protocol acp

# Run an on-demand L3 live smoke test (consumes 1 minimal turn)
kdk worker test claude-code --live
```

### Worker Inference Modes (`inference_mode`)

Every external worker declares how it performs inference so policy and routing stay explicit:

| Mode | Required Settings | Use When |
| --- | --- | --- |
| **`self_managed_cloud`** | `network_policy: allow_egress`, no worker-level `backend`/`model_id` | The external CLI uses its own cloud account/subscription (e.g., Claude Code, Codex, Gemini CLI). |
| **`kdk_backend`** | `use_node_backend_proxy: true`, no worker-level `backend`/`model_id` | The worker routes through KestrelDock's per-run `127.0.0.1` loopback proxy using the resolved Role's backend/fallback pool (keys never touch disk). |
| **`local_backend`** | `network_policy: local_only`, explicit `backend` + `model_id` | The worker talks strictly to a declared local backend/model on the node. |

### Layered Worker Readiness & Circuit Breaking
- **L1 (Binary check)**: executable exists and is runnable.
- **L2 / ACP (Zero-token auth check)**: checks configured `env_any`, `files_any`, `status_command`, or ACP `initialize` + `session/new` handshake (TTL-cached).
- **L3 (On-demand live smoke)**: triggered manually via `kdk worker test <id> --live` or Dashboard button.
- **Passive runtime circuit breaker**: `auth_failed` or `quota_exceeded` responses fast-fail the worker into cooldown without breaking idempotency guards.

## 3. Understanding Three-Tier Node Readiness

KestrelDock evaluates every node across three independent layers:

| Layer | Meaning | What It Controls |
| --- | --- | --- |
| **1. Node Ready** | Node is online, heartbeat is fresh (`<=30s`), federation protocol is compatible, and pressure is not `critical`. | Control-plane ops, health probes, tool sync, and managed upgrades. |
| **2. Tool Ready** | `ToolReadinessProber` verified writable temp dir, readable workspace, and real sandbox execution (`bwrap` / Seatbelt / `windows_restricted`). | Eligibility for deterministic `tool_worker` tasks and `tool_runner` fallbacks. |
| **3. Worker Ready** | Model backends / external workers have completed real inference with validated non-empty output (`verified`), vs endpoint-only reachability (`reachable_unverified`), vs `unavailable`. | Routing priority (`verified` ranks strictly above `reachable_unverified`); blocks false-positive HTTP 200 endpoints that fail chat inference. |

When no reasoning worker is available on any eligible node, KestrelDock can enter an explicit deterministic `tool_runner` degradation path and report `fulfillment: complete | partial | context_only` honestly so callers never mistake partial context for completed reasoning.

## Related Guides

- [Web Dashboard Guide](./dashboard-guide.md)
- [Roles & Workflows](./roles-and-workflows.md)
- [Configuration Reference](./configuration.md)
- [Troubleshooting](./troubleshooting.md)
