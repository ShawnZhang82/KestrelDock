# Configuration Reference

[English](./configuration.md) | [简体中文](./configuration.zh-CN.md) · [← Documentation Map](../README.md)

KestrelDock keeps operational state, role packs, MCP server definitions, workers, nodes, and gateway settings under its home directory. Environment variables can override selected paths and runtime behavior. Only set an override when you intentionally want to move that part of the configuration.

## 1. Configuration Layout

The default KestrelDock home is under the current user's home directory:

| Path | Purpose |
| --- | --- |
| ~/.kestreldock/runs/ | Run metadata and task execution state. |
| ~/.kestreldock/runs/state.sqlite | SQLite state store. |
| ~/.kestreldock/outputs/ | Task output and generated artifacts. |
| ~/.kestreldock/conversations/ | Task conversation records. |
| ~/.kestreldock/projects/ | Managed project data. |
| ~/.kestreldock/workspaces/ | Isolated task workspaces and Git worktrees. |
| ~/.kestreldock/projects.yaml | Project registry. |
| ~/.kestreldock/mcp_servers.yaml | MCP server pool configuration. |
| ~/.kestreldock/workers.yaml | External CLI worker configuration. |
| ~/.kestreldock/nodes.yaml | Federated node registry (including per-node `allow_remote_shell` and Hub-owned `ops_ssh` allowlist config). |
| ~/.kestreldock/secrets/kdk-hub-ops_ed25519 | Hub-dedicated ops SSH private key (`0600`, paired with pinned `known_hosts`; never exposed to cloud AI). |
| ~/.kestreldock/secrets/tailscale-auth-key | Optional Hub-stored reusable Tailscale auth key (`0600`) for unattended `bootstrap_vps_node` tailnet join. |
| ~/.kestreldock/gateway.yaml | Gateway identity and credential state. |
| ~/.kestreldock/ops-hub.yaml | Connection config (URL, etc.) for non-Hub nodes talking to the Ops Hub. The Hub token lives separately in `~/.kestreldock/secrets/hub-token` (`0600`), never inline in YAML. Without this file, ops tools use the local-direct view. |
| ~/.kestreldock/ops-autonomy.yaml | Fleet-ops autonomy policy (`auto` allowlist per action, cooldowns, daily caps, thresholds, concurrency caps); invalid config fails closed. By default only temp cleanup and retention quarantine apply are `auto`; restart/rollout/Hub actions have hard approval floors. |
| ~/.kestreldock/deployment-profiles.yaml | Hub-side managed deployment profiles (`purpose`, `deploy_enabled`, install layout, adapter). |
| ~/.kestreldock/release-cache/ | Hub-side verified release cache directory served through signed intranet URLs (pruned per retention policy). |
| ~/.kestreldock/roles/ | User role and role-group overlays. |
| ~/.kestreldock/tools/ | Custom local tools. |

Keep the runs directory and its SQLite database on storage that supports normal local file locking. Back up the database using a SQLite-consistent backup method rather than copying a live database file while writes are active.

## 2. Environment Variable Reference

The following variables are optional overrides or runtime controls. An unset variable leaves the corresponding built-in path or behavior in effect.

### Home and storage

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_HOME | Override the KestrelDock home directory. |
| KESTRELDOCK_DATA_DIR | Override the root for operational data. |
| KESTRELDOCK_PROFILE | Select the runtime profile. |

### Projects and role configuration

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_PROJECTS_DIR | Override the managed projects directory. |
| KESTRELDOCK_PROJECTS_FILE | Override the project registry file. |
| KESTRELDOCK_USER_ROLES_DIR | Override the user role overlay directory. |
| KESTRELDOCK_AGENTS_FILE | Override the agent registry file. |

### MCP servers, workers, and tools

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_MCP_SERVERS_FILE | Override the MCP server pool file. |
| KESTRELDOCK_WORKERS_FILE | Override the external worker registry file. |
| KESTRELDOCK_TOOLS_DIR | Override the custom tools directory. |
| KESTRELDOCK_PI_BIN | Select the executable used for the Pi worker integration. |
| KESTRELDOCK_DOCKER_IMAGE | Override the Docker image used by supported isolated worker flows. |

### Worker inference modes

External CLI Workers may declare `inference_mode` in `workers.yaml`, through `kdk worker add --inference-mode <mode>`, or in the Dashboard Worker editor:

| Mode | Purpose | Required fields and behavior |
| --- | --- | --- |
| `kdk_backend` | Use the Role/Agent-resolved KDK Backend, which may be local or cloud. | External CLIs must set `use_node_backend_proxy: true`. Built-in Pi/Generic Agent use this model implicitly. |
| `local_backend` | Connect an external CLI to a declared local model while allowing direct (non-proxy) execution. | Set `backend`, `model_id`, and `network_policy: local_only`. The Backend must exist, be local, and have an enabled model entry when its model catalog is configured. |
| `self_managed_cloud` | Use the CLI's own subscription, OAuth login, or cloud API credential. | Set `network_policy: allow_egress`; no KDK Backend is required. |

```yaml
version: 1
workers:
  local_cli:
    title: Local CLI
    command: my-cli
    args: ['{prompt}']
    inference_mode: local_backend
    backend: local_primary
    model_id: qwen-local
    network_policy: local_only
```

The Dashboard requires an explicit mode for newly created Workers and shows mode-specific fields and evidence badges. Existing REST/YAML configurations may omit the mode. Proxy-backed Workers retain `kdk_backend` behavior; proxy-free egress Workers retain independent cloud behavior. Proxy-free `local_only` Workers without an explicit mode appear as `unclassified_legacy` and do not acquire an invented model association.

CLI executable/auth/ACP checks (L1/L2) report `reachable_unverified`, not proof of inference. Successful on-demand L3 smoke tests and real task execution record `verified` execution evidence for five minutes by default, with a maximum fifteen-minute TTL. Auth/quota circuit trips and failed L3 tests revoke that evidence; ordinary task-specific errors do not. L3 is never a scheduled background probe.

Explicit `agent_requirements.backend` and `agent_requirements.model_id` also constrain primary reasoning-Worker placement. If no matching model Worker remains, deterministic `tool_runner` fallback is allowed only when `allow_partial: true` and applicable Workflow policy accepts degradation. Such results are `partial` or `context_only`; with degradation disallowed, KDK fails without invoking the fallback.

### Hub Release cache and private-network upgrades

Hub-managed KDK Agent upgrades normally download Release artifacts from GitHub. For nodes without GitHub access, Hub can serve its existing verified `release-cache` through short-lived signed URLs.

| Variable | Location | Purpose |
| --- | --- | --- |
| `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` | Hub | Exact private origin reachable by nodes, for example `http://<tailscale-ip>:8790`. Enables node-specific Hub-signed download URLs. |
| `KDK_RELEASE_DOWNLOAD_HOSTS` | Each node | Comma-separated hostnames/IPs allowed for Release downloads in addition to the built-in GitHub hosts. Include the Hub hostname/IP. |

Grant URLs expire after ten minutes by default and are capped at thirty minutes. They bind the target node, Release, filename, SHA-256, and Hub origin. Hub streams only an existing cache file whose digest matches the grant. Each node receives a freshly minted URL immediately before its own rollout; URLs are never shared across nodes.

Plain HTTP is accepted only for loopback or Tailscale CGNAT (`100.64.0.0/10`) addresses. Other HTTP origins and all Hub-cache redirects are rejected. The Hub listener must explicitly bind to the approved private interface and match the configured base URL; do not expose an unrestricted `0.0.0.0` listener as a shortcut.

When `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` is absent, existing GitHub download behavior is unchanged. Nodes running versions without Hub-origin support require one explicit authenticated out-of-band bootstrap before they can use this path. Host-key verification must remain enabled. See [Upgrade and Release Management](./upgrade-management.md) for service persistence, rollout, and recovery procedures.

### Gateway, nodes, and workspace policy

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_NODES_FILE | Override the federated node registry file. |
| KESTRELDOCK_GATEWAY_FILE | Override the gateway settings file. |
| KESTRELDOCK_GATEWAY_TOKEN | Supply or override the gateway master credential at runtime. |
| KESTRELDOCK_NODE_ID | Override the local node identity. |
| KESTRELDOCK_ALLOWED_WORKSPACES | Define the workspace roots that local task execution may access. |
| KESTRELDOCK_TAILSCALE_AUTH_KEY | Optional Hub-side Tailscale auth key used by `bootstrap_vps_node` (falls back to `~/.kestreldock/secrets/tailscale-auth-key`). |
| KDK_OPS_SSH_PUBKEY / KDK_OPS_SSH_HUB_IP | Auto-authorize Hub ops SSH public key with `restrict,from="<ip>"` during `install-service.sh install`. |

### Diagnostics

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_LIVE | Enable the live test mode used by the live test workflow. |

## 3. Secrets and Credential Handling

- Do not commit gateway credentials, node credentials, OAuth client secrets, or private MCP server credentials.
- Gateway credential state is persisted in gateway.yaml with restrictive 0600 file permissions.
- Prefer environment-variable expansion for secrets referenced by custom MCP server and node configuration. Keep the secret value in the process environment or a dedicated secret manager rather than in a checked-in YAML file.
- Restrict read access to the KestrelDock home directory and its gateway settings.
- Rotate gateway credentials when a user, machine, or client should no longer have access. Revoke OAuth clients that are no longer required.
- Never paste credentials into task prompts, documentation, terminal transcripts, or shell history.

For remote access, pair the gateway's credential model with a private network or a properly configured HTTPS tunnel. See [Cloudflare and Tailscale Hub](./cloudflare-tailscale-hub.md) for deployment and network details.

## 4. Workspace Boundaries

KESTRELDOCK_ALLOWED_WORKSPACES is a security boundary, not just a convenience path. Configure only the directories that a task role is expected to read or modify. Keep system directories, user credential directories, the KestrelDock state directory, and unrelated repositories outside the allowed roots.

Role packs further constrain task tools and write permissions. A primary MCP client can request work, but it should not be treated as an authority that can expand locally configured role policy.

For code-writing tasks, changes are created in an isolated Git worktree and require an explicit review/approval step before being applied to the source workspace. Read-only clients should use the read-only gateway endpoint where appropriate.

## 5. Configuration Change Checklist

1. Back up the relevant YAML file before changing it.
2. Change one configuration area at a time.
3. Run kdk status and inspect the reported configuration/worker health.
4. For node changes, run kdk node list and kdk node test <node-id>.
5. For client changes, restart the client so it reloads its MCP configuration.
6. For gateway changes, verify the local health endpoint and confirm that only intended network interfaces are reachable.

## Related Guides

- [Getting Started](./getting-started.md)
- [CLI Reference](./cli-reference.md)
- [Multi-Node Federation](./multi-node-federation.md)
- [Upgrade and Release Management](./upgrade-management.md)
- [Architecture](../dev/architecture.md)
- [Cloudflare and Tailscale Hub](./cloudflare-tailscale-hub.md)
