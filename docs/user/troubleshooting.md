# Troubleshooting & Diagnostics Guide

> 🌐 **Language / 语言**: **English** | [简体中文](./troubleshooting.zh-CN.md)

Use this guide to quickly diagnose common KestrelDock runtime, worker, model, federation, and upgrade issues.

---

## 1. First Diagnostic Commands to Run

Before changing configuration, collect ground-truth health state:

```bash
# Full local environment, backend, tool-worker, and role readiness check
kdk doctor

# Detailed JSON health report (includes Node / Tool / Worker 3-tier readiness)
kdk status --json

# Recent logs for dispatcher / worker / remote server
kdk logs --tail 100
```

In the Web Dashboard, open **Nodes & Ops → Node Detail** to see the exact **Three-Tier Readiness** breakdown (`Node Ready`, `Tool Ready`, `Worker Ready`) and recent health transitions.

---

## 2. Understanding Three-Tier Readiness (`Node` / `Tool` / `Worker`)

Since v0.9.5+, KestrelDock evaluates node readiness on three independent axes:

| Tier | What It Means | Common Failure Cause |
| :--- | :--- | :--- |
| **`Node Ready`** | Host is online, heartbeat is fresh, protocol version is compatible | Process stopped, firewall/Tailscale down, expired federation token |
| **`Tool Ready`** | `ToolWorker` actually passed a live sandboxed probe (`tool-readiness-prober`) | Sandbox binary missing (`bwrap`/Docker), broken workspace path, repeated tool failures tripped cooldown |
| **`Worker Ready`** | Model backend completed a real end-to-end inference probe and passed verification | Invalid API key, rate limit (`429`), model returned empty/unverifiable output, `<think>` truncation |

> **Key Insight**: A node with `Node Ready = true`, `Tool Ready = true`, and `Worker Ready = false` can still run `general/tool_runner` and deterministic workflow tool stages, while LLM reasoning stages automatically skip it and route to a `Worker Ready` node.

---

## 3. Common Symptoms & Fixes

### 3.1 `tool_sandbox_unavailable` or `Tool Ready = unavailable`

**Symptom**: Tasks targeting `general/tool_runner` or tool stages fail preflight with `tool_sandbox_unavailable`, or `kdk doctor` reports `Tool Ready: degraded/unavailable`.

**Checks & Fixes**:
1. **Linux**: Verify Bubblewrap (`bwrap`) is installed and unprivileged user namespaces are allowed (`bwrap --ro-bind / / true`). If running inside a restricted container without user namespaces, configure the `docker` sandbox or review `sandbox_mode` in `~/.kestreldock/config.yaml`.
2. **macOS**: Verify `sandbox-exec` is available and workspace paths are not blocked by macOS TCC permissions.
3. **Windows**: KestrelDock uses `windows_restricted` (Job Objects + restricted environment). Ensure paths do not contain broken NTFS junctions or symlink escapes.
4. **Cooldown tripped**: Two consecutive real tool-execution failures put `ToolReadinessProber` into a 60s cooldown. Fix the underlying sandbox error and re-run `kdk doctor` (or wait for the cooldown window to clear).

### 3.2 `bound_model_inference_failed` / Empty Output / `<think>` Truncation / HTTP 429

**Symptom**: A role fails with `bound_model_inference_failed`, `provider_rate_limited`, or reasoning models exhaust `max_tokens` inside `<think>...</think>` without producing final output.

**Checks & Fixes**:
1. **Run a live backend probe**: In Dashboard **Nodes & Ops → Model Pool** or via `kdk doctor`, inspect the last probe status and latency for each backend.
2. **Configure fallback chains**: Add at least one secondary backend or fallback model in `~/.kestreldock/config.yaml` (see [Models, Backends & Workers Guide](./models-and-workers.md)) so `ResilientBackendRouter` automatically fails over on `429` / `5xx` / timeout.
3. **Reasoning models (`<think>`)**: Increase `max_tokens` for reasoning roles or ensure the backend returns `reasoning_content` cleanly; KestrelDock extracts/validates final content and marks truncated reasoning-only outputs as failed probes rather than silently passing them.
4. **Local Ollama / vLLM / oMLX**: Check the local daemon is listening on the configured `base_url` and the exact `model_id` matches `GET /v1/models`.

### 3.3 `invalid_worker_inference` When Registering or Starting an External Worker

**Symptom**: Worker configuration is rejected with `invalid_worker_inference` or `unsupported_inference_mode`.

**Cause**: Since v0.9.5, every external worker (`pi_worker`, `cli_worker`, etc.) must declare an explicit, consistent `inference_mode`:

- **`kdk_backend`**: Must set `use_node_backend_proxy: true` and **omit** worker-level `backend` / `model_id` (the node's loopback proxy routes calls using KestrelDock's resilient model pool).
- **`local_backend`**: Must set `network_policy: "local_only"` and specify both `backend` and `model_id`.
- **`self_managed_cloud`**: Must set `network_policy: "allow_egress"` and **omit** worker-level `backend` / `model_id` (the worker manages its own cloud API credentials).

Check your worker entry in `~/.kestreldock/workers.yaml` or Dashboard **Models & Settings → External Workers**.

### 3.4 Node Shows `deployment_runtime.managed = false` or Upgrade Skipped

**Symptom**: Hub Dashboard shows a node cannot be upgraded remotely via managed rollout, or `push-release` reports `unmanaged_node`.

**Cause**: The node was installed manually (e.g., `git clone` + `npm run build`) rather than using the Hub-managed `kdk_agent` + Watchdog layout.

**Fix**:
1. Migrate the node to the managed release layout using the one-line installer or migration command documented in [Upgrade & Release Management](./upgrade-management.md).
2. Verify `kdk status --json` reports `deployment_runtime.managed: true` and `watchdog` is active.

### 3.5 Private / Intranet Node Fails to Download Release from GitHub

**Symptom**: Managed upgrade on an intranet or restricted-egress VPS times out reaching `github.com`.

**Fix**:
1. Enable and verify the Hub's signed release cache (`KDK_RELEASE_HUB_URL` pointing to your Hub over Tailscale/LAN, or configure `release_cache` on the Hub).
2. KestrelDock v0.9.6 automatically issues short-lived HMAC-signed download grants (`release-download-grant`) for loopback/Tailscale/private Hub URLs so worker nodes fetch verified `.tar.gz` artifacts directly from the Hub without public GitHub access.

### 3.6 Workflow Stage Rejected with `no_eligible_candidate`

**Symptom**: Running a workflow fails placement with `no_eligible_candidate`.

**Checks & Fixes**:
1. Inspect the placement diagnostics in `kdk workflow status <run_id>` or Dashboard **Workflows → Run Detail** — KestrelDock prints the per-node rejection reasons.
2. Common causes:
   - Required binary or font missing on target node (e.g., `ffmpeg`, `soffice`, `pdftoppm`, `font.cjk`).
   - Required role is `unavailable` on all nodes (`Worker Ready = false`).
   - Stage has an overly narrow `allowedNodes` filter or `minMemoryGb` requirement.
3. Either install the missing system tool on an eligible node (and refresh capabilities) or broaden the stage's node selector.

### 3.7 Remote MCP / OAuth / Tailscale Connection Failures

**Symptom**: ChatGPT / Claude / Gemini Web / Cursor cannot connect to the Hub's remote MCP endpoint, or returns `401 Unauthorized`.

**Checks & Fixes**:
1. Confirm the remote MCP server is running and reachable over HTTPS (via Cloudflare Tunnel or Tailscale Funnel — see [Cloudflare + Tailscale Hub Setup](./cloudflare-tailscale-hub.md)).
2. Verify the OAuth client ID and redirect URI match your registered client; regenerate a short-lived authorization token if expired.
3. Check `~/.kestreldock/logs/` for `401` / `403` audit entries showing whether the failure was token expiry, scope mismatch, or tenant policy rejection.

---

## 4. Escalating to Engineering Debugging

If you need to trace a specific error code directly to source code, see the **Bug-Hunting Quick Lookup Table** in [Engineering Design Index](../dev/README.md).
