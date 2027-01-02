# Upgrade and Release Management

[English](./upgrade-management.md) | [简体中文](./upgrade-management.zh-CN.md) · [← Documentation Map](../README.md)

This guide covers operator upgrades for KestrelDock Hub and compute nodes. It applies to managed releases using `active-release.json`, the Watchdog launcher, and Hub-driven DeploymentCore upgrades. For maintainer versioning and GitHub Release publication, see [Development and Release Guide](../dev/development.md).

## 1. Upgrade architecture

| Component | Responsibility |
| --- | --- |
| GitHub Release | Publishes the immutable npm/universal artifacts, manifest, and `SHA256SUMS.txt`. |
| ReleaseUpgradeManager | Resolves the target Release, probes nodes, produces the dry-run plan, and tracks the upgrade job. |
| DeploymentCore | Selects the authorized transport and coordinates stage, switch, verification, fail-stop, and rollback evidence. |
| KDK Agent Provider | Sends target-bound deployment operations to a registered node's authenticated `/ops/deployment` endpoint. |
| Managed runtime | Stores immutable files under `releases/`, records active/pending/previous Releases in `active-release.json`, and starts the selected Release through the Watchdog. |
| Hub Release cache | Optionally serves a verified artifact through a short-lived, node-bound signed URL when a node cannot use GitHub. |

A node being online does not by itself make it deployable. Its registry entry, deployment profile, transport, platform, managed runtime, and authorization must all be eligible.

## 2. Choose the correct upgrade path

| Target | Supported path |
| --- | --- |
| Any node via interactive CLI | Run `kdk update` (alias: `kdk upgrade`) directly on the machine: auto-detects node role (`hub` / `member` / `standalone`) to recommend Hub-managed vs direct GitHub upgrade, and lets you choose manually interactively or via `--source auto\|hub\|github` (`--check`, `--version vX.Y.Z`, `--scope self\|hub\|nodes\|all`, `-y`). |
| Managed compute node | `kdk fleet sync` from the Hub (or `kdk update --source hub` on the node itself), normally using the node's KDK Agent deployment channel. |
| Node without GitHub access | One authenticated offline bootstrap if required, then `kdk fleet sync` through the Hub Release cache. |
| Source-linked Hub | Use the Dashboard Node Ops upgrade workflow or the documented maintainer process. `kdk fleet sync` targets nodes; it does not upgrade the Hub itself. |
| Development checkout | Pull and build explicitly, then restart the relevant services. Do not treat a source checkout as a managed immutable Release. |
| Legacy global-npm node | Migrate to the managed Watchdog layout before relying on Hub-managed upgrades. |

The Dashboard can also start Release upgrades. Keep its service environment aligned with the Hub CLI environment, especially when Hub-cache downloads are enabled.

### 2.1 Hub self-upgrade modes and post-restart health verification

Hub self-upgrade always targets the **actual running package root** (resolved from the executing module location and `realpath`, never from `cwd`/`projectRoot`) in one of three layout modes:

- **`git` checkout mode** (runtime directory has `.git`, e.g. a dev-phase Hub): checks working-tree cleanliness (ignoring `node-compile-cache/` and `outputs/`), backs up Hub state, checks out the immutable tag commit, runs `npm ci --include=dev --no-audit --no-fund` when manifests/lockfile changed (or `node_modules` is missing), runs `npm run build`, and refreshes `build-info.json`. **If install or build fails, it checks out the previous commit, restores `build-info.json`, rebuilds to roll back, and never restarts services.**
- **`archive` package mode** (non-git runtime directory): uses the verified universal archive (manifest + `SHA256SUMS` + archive sha256 verified), extracts and validates entrypoint and version in a sibling staging directory, and atomically `rename`-swaps the package directory while retaining the previous directory for rollback.
- **`pointer` layout mode** (`active-release.json` present): extracts the verified release into `releases/vX.Y.Z-<commit12>/`, stages `pending`, restarts services, and resets the pointer back to the previous active release if post-restart health verification fails.

When service restart is enabled (`restart_hub_services=true`) and supported on the platform, restart and **post-restart health verification run in a separate verifier process** (on Linux launched via `systemd-run --user --collect` so restarting `kdk-web` cannot kill the verifier):

1. The verifier restarts Hub services, then polls `/health` (`version` and `git_commit`) and Web `/api/status` (`version`) for up to 120s.
2. The job stays `running` (`hub_result.status = restarting`) with progress persisted to disk so the UI keeps tracking it.
3. On health pass the verifier writes the terminal job state; on timeout/failure it **automatically rolls back and restarts the previous version**, recording `failed` with rollback details.

Non-Hub nodes (local `node_id` differs from configured `hub_node_id`) that have `ops-hub.yaml` configured delegate upgrade requests server-side to Hub `kdk serve` (`8790`) `/api/system/upgrade*` REST endpoints (which enforce `platformOperator` Bearer auth). These responses report `upgrade_mode: 'hub_proxy'`, and the Dashboard scope options execute on Hub with their literal meanings without touching the local dev checkout. Non-Hub nodes without `ops-hub.yaml` (`local_non_hub`) refuse `scope: 'hub'` and disable Hub scopes in the UI. Proxying forwards only whitelisted paths and fields, never follows redirects, and returns 502 on Hub connectivity failure rather than falling back to local execution.

The `restart_hub_services` checkbox (labeled "升级 Hub 后重启服务并核验健康" / "Restart Hub services and verify health after Hub upgrade") only applies when scope includes Hub (`hub` or `all`); it is disabled for `nodes` scope because upgrading remote nodes never restarts Hub. Restarting Hub services alone does not upgrade Hub code.

### 2.2 Persistence, cancellation, timeout, and restart recovery

- Every job is persisted atomically to `<userDataDir>/upgrade-jobs/<job_id>.json` (last 50 retained), exposed via:
  - `GET /api/system/upgrade/status?job_id=<id>` — fetch a persisted job by ID (survives restarts; returns `job: null` if unknown).
  - `GET /api/system/upgrade/jobs?limit=N` — recent job history (Dashboard shows a paginated job table).
  - `POST /api/system/upgrade/cancel` — cooperative cancellation (stops dispatching further work at safe checkpoints after the in-flight atomic node step/batch finishes; already-upgraded nodes are not downgraded).
- Jobs have a total time budget (default 30 minutes); exceeding it stops at a safe checkpoint with `current_step: timed_out` and releases the single-flight lock.
- On process startup, non-terminal jobs without a live external-verifier lease are marked **`interrupted`** with an explanatory error and release the lock. Previously completed jobs remain visible as the latest job instead of resetting to a blank `idle`.
- Dashboard polling uses self-scheduling `setTimeout` (next request scheduled only after the previous settles, 8s request timeout) and follows the exact `job_id`. Poll failures display a warning banner with the error and auto-recover; a null/mismatched `job_id` shows a tracking-lost notice and unlocks the buttons. Failed/interrupted jobs render error banners, `hub_result` details, and wrapped log tails directly.

## 3. Preflight

Run these commands on the Hub:

```bash
kdk fleet status --refresh
kdk fleet verify
kdk node list
kdk node test <node-id>
```

Confirm the following before changing a service:

1. The target Release exists and its artifact, manifest, and checksum are available.
2. The node is online, enabled, compatible, and not excluded as read-only or development-only.
3. The node has an authorized deployment transport and a managed runtime. `/health` should report `deployment_runtime.managed: true`.
4. The current version and `git_commit` are known, and the previous Release remains available for recovery.
5. The Hub and node have enough disk space, and any required backup has completed.

Preview one node before applying anything:

```bash
kdk fleet sync --target <node-id> --tag vX.Y.Z --dry-run
```

Dry-run is the default when `--apply` is absent. Review `action`, `reason_code`, `deploy_method`, current version, and current commit for every planned node.

## 4. Standard node rollout

Upgrade one canary first:

```bash
kdk fleet sync --target <canary-node-id> --tag vX.Y.Z --apply
kdk fleet verify
kdk node test <canary-node-id>
```

After the canary passes all checks in Section 6, upgrade the remaining nodes deliberately, one node or one approved batch at a time:

```bash
kdk fleet sync --target <next-node-id> --tag vX.Y.Z --dry-run
kdk fleet sync --target <next-node-id> --tag vX.Y.Z --apply
```

The apply result includes a job ID and per-node status. A failed node must not be hidden by a later successful node; inspect the job and stop the rollout when fail-stop or rollback verification fails.

`--force` is a recovery option, not the normal upgrade path. It can authorize an explicit same-version reinstall or downgrade after a dry-run and compatibility review.

## 5. Private-network upgrades through the Hub cache

### 5.1 Required configuration

Set the Hub origin that nodes can reach directly:

```bash
export KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL=http://100.100.10.10:8790
```

Replace the example Tailscale address with the Hub's approved address. Set the same variable in the Hub gateway service and in the Dashboard service when either can initiate upgrades. A shell `export` affects only commands started from that shell.

On every participating node, allow that Hub host for Release downloads:

```bash
export KDK_RELEASE_DOWNLOAD_HOSTS=100.100.10.10
```

Persist these variables with the service manager rather than relying on an interactive shell. For a systemd service, use a reviewed drop-in such as:

```ini
# Hub gateway/Dashboard drop-in
[Service]
Environment=KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL=http://100.100.10.10:8790
```

```ini
# Compute-node drop-in
[Service]
Environment=KDK_RELEASE_DOWNLOAD_HOSTS=100.100.10.10
```

Reload the unit, restart the relevant service, and verify that the process inherited the intended variable. Do not print the whole process environment when checking it.

### 5.2 Listener and grant rules

- Bind `kdk serve` explicitly to the approved Tailscale/private interface. Do not use an unrestricted `0.0.0.0` listener as a shortcut.
- Match `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` to that listener's exact origin.
- Plain HTTP is allowed only for loopback or Tailscale CGNAT addresses. Hub-cache redirects are rejected.
- Grants normally expire after ten minutes, are capped at thirty minutes, and bind the node, Release, filename, SHA-256, and origin.
- Hub creates a fresh grant immediately before each node's rollout. Do not copy a signed URL to another node or log it.
- The node still verifies SHA-256, the exact commit, and health after activation.

If Cloudflare or another tunnel still targets `127.0.0.1:8790`, preserve that path with a loopback-only proxy to the private listener, or update the tunnel target deliberately. Verify both addresses after the change:

```bash
curl -fsS http://127.0.0.1:8790/health
curl -fsS http://100.100.10.10:8790/health
curl -fsS https://kdkhub.example.com/health
```

Use the deployment's actual addresses and replace the example public hostname.

### 5.3 First bootstrap for an old node

A node whose runtime does not understand Hub download hosts needs one authenticated out-of-band bootstrap before Hub-signed upgrades can work.

1. Build or download the official universal artifact, manifest, `SHA256SUMS.txt`, and current installer on a trusted machine.
2. Verify the artifact checksum and the target host's SSH host key.
3. Transfer the bundle through an authenticated channel, such as the Hub's approved SSH identity. Do not disable host-key checking or use a KDK shell task to bypass the deployment boundary.
4. Run the installer as the service user so existing managed files remain writable by that user:

```bash
bash install.sh \
  --from-dir /path/to/release-bundle \
  --version vX.Y.Z \
  --install-root /opt/kestreldock \
  --bin-dir "$HOME/.local/bin"
```

5. Persist `KDK_RELEASE_DOWNLOAD_HOSTS`, restart the existing managed service, and verify version, commit, health, and previous Release.
6. Return to the Hub and run a dry-run before any Hub-cache apply.

The installer verifies the artifact again before installation. Keep node identity, credentials, state, and configuration outside immutable Release directories.

## 6. Post-upgrade verification

For each node, verify all of the following:

- `/health` returns `ok: true`, the target `version`, and the exact expected `git_commit`.
- `deployment_runtime.managed` is true.
- `active_release` is the intended Release and `pending_release` is null.
- `previous_release` is present and its CLI entrypoint still exists.
- `last_switch_status` and `last_switch_reason` show a healthy promotion, not an unresolved rollback.
- The service manager reports the service active/running.
- `kdk node test <node-id>` and `kdk fleet verify` succeed from the Hub.
- A final normal dry-run reports `already_up_to_date`:

```bash
kdk fleet sync --target <node-id> --tag vX.Y.Z --dry-run
```

For Hub-cache rollouts, also confirm that the node can reach the Hub private `/health` endpoint and that the job records download/cache reuse without exposing the signed grant.

## 7. Rollback and recovery

The managed Watchdog can autonomously reject a failed pending Release and relaunch the previous active Release after its startup-attempt budget is exhausted. DeploymentCore also records whether rollback was attempted and verified. Neither behavior should be replaced with manual deletion or editing of Release directories.

To perform an explicit recovery to a known-good published Release:

```bash
kdk fleet sync --target <node-id> --tag v0.9.5 --dry-run --force
kdk fleet sync --target <node-id> --tag v0.9.5 --apply --force
```

Replace the example tag with the node's reviewed known-good Release. Confirm compatibility and recovery authorization first, then repeat every check in Section 6. A same-version `--force` rollout can be used as an explicit recovery/reinstall test; it is not required for routine upgrades.

If rollback verification fails, stop further fleet changes and diagnose the affected node through its service manager and logs. Preserve the active and previous Release directories until recovery is complete.

## 8. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `provider_unavailable` or no KDK Agent provider | Hub version/process, node `deployment_transport`, control-channel binding, deployment profile, and node credential availability. Do not print the credential. |
| `deployment_runtime.managed: false` | Migrate the legacy installation to the managed Watchdog layout before using managed upgrades. |
| Download host rejected | `KDK_RELEASE_DOWNLOAD_HOSTS`, exact Hub hostname/IP, private-HTTP restrictions, and process restart after configuration. |
| SHA-256 or commit mismatch | Release manifest, `SHA256SUMS.txt`, cached artifact integrity, and the exact artifact selected for the node's platform. Do not bypass verification. |
| Hub-cache URL rejected or expired | Hub base URL, per-node grant generation, cache presence/digest, TTL, and whether a URL was incorrectly shared between nodes. |
| Node upgrade succeeded but public Hub returned 502 | Whether the tunnel still targets loopback after the Hub was bound to Tailscale; restore a loopback-only path and retest public and private health. |
| Offline install cannot find the CLI entrypoint | Use the current installer. Older installers could misread macOS AppleDouble metadata; current builds suppress that metadata and current installers tolerate it. |
| Offline install fails at the `kdk` shim | Use the current installer, which atomically replaces dangling npm-era CLI symlinks. Confirm the service user owns the managed root and shim directory. |
| Rollback failed | Stop the rollout, inspect service/Watchdog logs and `active-release.json`, and preserve active/previous Releases for diagnosis. |
| UI stuck on "Upgrade running" while backend finished | Upgrade to a build with persistent `job_id` polling and refresh the browser once; historical jobs are available in the paginated job history table. |
| `interrupted_by_restart` or tracking-lost notice | Hub service restarted mid-job without an external verifier taking over. Verify actual node/Hub versions (`/api/nodes?refresh=1`, `/health`) before retrying. |

## Related guides

- [Configuration](./configuration.md) — environment variables, credentials, and cache restrictions.
- [Multi-Node Federation](./multi-node-federation.md) — Hub/node topology and private networking.
- [Cloudflare and Tailscale Hub](./cloudflare-tailscale-hub.md) — public and private listener deployment.
- [Deployment artifacts](../../scripts/deploy/README.md) — artifact verification and low-level installation helpers.
- [Development and Release Guide](../dev/development.md) — maintainer tests, version tags, and GitHub Release publication.
