# Multi-Node Federation and Remote Gateway

[English](./multi-node-federation.md) | [简体中文](./multi-node-federation.zh-CN.md) · [← Documentation Map](../README.md)

KestrelDock uses one Hub as the client-facing control plane and can register other machines as compute nodes. A common production layout exposes only the Hub through an HTTPS tunnel while worker nodes communicate with the Hub over a private network.

## 1. Topology and Responsibilities

- **Primary client**: Gemini Web, Claude Web, an IDE, or another MCP-capable agent host. It connects to the Hub, not directly to every worker.
- **Hub**: runs kdk serve, authenticates MCP clients, maintains the node registry, routes tasks, and federates task/event reads.
- **Compute node**: runs its own kdk serve endpoint, local workers, allowed workspaces, and local state database.
- **Private network / HTTPS edge**: carries encrypted client traffic to the Hub and node traffic between trusted machines.

The Hub can be a lightweight host. Model-backed execution depends on the capabilities and runtime configuration of the selected compute node; deterministic local tools may still be useful on a Hub without a local model backend.

## 2. Gateway Endpoints

The remote gateway uses Streamable HTTP MCP. Common endpoints are:

| Endpoint | Purpose |
| --- | --- |
| /mcp | Full policy-controlled MCP access. |
| /mcp/ro | Restricted read-only MCP access. |
| /health | Gateway health and version information. |
| /federation/info | Federation metadata for node discovery and diagnostics. |

The gateway port is intentionally separate from the web dashboard. The gateway does not expose the administrative dashboard or its general /api routes; those routes return 404 on the gateway listener.

## 3. Start the Hub

Install KestrelDock on the Hub, then start the gateway bound to loopback when a tunnel or reverse proxy will provide the external HTTPS entry:

    kdk serve --host 127.0.0.1 --port 8790 --node-id kdk-hub --allow-workspace /srv/codeworks --public-url https://kdkhub.example.com

Replace the workspace and public URL with values for the deployment. The gateway's default local bind is 127.0.0.1:8790.

For a Cloudflare Tunnel deployment, configure the public hostname to forward HTTP traffic to the local gateway. Do not expose the administrative dashboard through the same public hostname. For a private deployment, Tailscale Serve or a private reverse proxy can provide access without a public inbound port.

See [Cloudflare Tunnel and Tailscale deployment](./cloudflare-tailscale-hub.md) for the full production sequence, including service installation and endpoint checks.

## 4. Start a Compute Node

1. Install and sign in to Tailscale on the Hub and compute host, using the same private network.
2. Find the compute host's Tailscale IPv4 address.
3. Install KestrelDock and build it on that machine.
4. Bind the worker gateway to the machine's Tailscale address, not to a public interface:

    kdk serve --host 100.100.10.20 --port 8790 --node-id mac-m5 --allow-workspace /Users/worker/workspace

Use the actual Tailscale address and workspace path for that device. The node ID should be unique within the federation. KestrelDock can derive a per-device identity; KESTRELDOCK_NODE_ID is available when an explicit override is required.

The Hub and compute node keep independent local state. Avoid copying a live state directory from one machine to another.

### Linux / macOS Managed Compute Node (`install-service.sh`)

To run a managed `active-release.json` + Watchdog background service on Linux (`systemd --user` by default, no `sudo`, or `--system` for `/etc/systemd/system/kdk.service`) or macOS (`LaunchAgents`), use `scripts/linux/install-service.sh`:

```bash
# Install and start managed background gateway (auto-detects Tailscale IPv4)
bash scripts/linux/install-service.sh install --node-id tokyo-vps --allow-workspace /home/ubuntu/workspace

# Migrate an existing global-npm node into the managed Watchdog layout
bash scripts/linux/install-service.sh migrate-managed --node-id tokyo-vps

# Lifecycle management
bash scripts/linux/install-service.sh status
bash scripts/linux/install-service.sh stop
bash scripts/linux/install-service.sh uninstall
```

### Windows Compute Node (Managed Watchdog Service & Tailscale Firewall)

On Windows 10/11, KestrelDock automatically selects the `windows-generic` profile with the native `windows_restricted` Job Object sandbox (no Docker or Administrator elevation required for normal execution). `scripts/windows/install-service.ps1` now defaults to the managed `%LOCALAPPDATA%\KestrelDock` (`active-release.json` + Watchdog self-healing rollback) layout, reusing an existing managed install or auto-migrating global-npm installs:

```powershell
# Install and start as a per-user managed Windows Scheduled Task (auto-detects Tailscale IPv4)
.\scripts\windows\install-service.ps1 -Action install -NodeId allen-winpad -AllowWorkspace C:\Users\allen\workspace

# Explicitly migrate an existing legacy global-npm Scheduled Task to managed layout
.\scripts\windows\install-service.ps1 -Action migrate-managed -NodeId allen-laptop

# Optional (run in elevated PowerShell): allow TCP 8790 strictly from Tailscale CGNAT (100.64.0.0/10)
.\scripts\windows\install-service.ps1 -Action install -Port 8790 -ConfigureFirewall

# Lifecycle management (status also prints deployment_runtime)
.\scripts\windows\install-service.ps1 -Action status
.\scripts\windows\install-service.ps1 -Action stop
.\scripts\windows\install-service.ps1 -Action uninstall
```

Logs are written under `%LOCALAPPDATA%\KestrelDock\logs\kdk-serve.log` and `kdk-serve.err.log` (or `%USERPROFILE%\.kestreldock\logs\` when using `-LegacyGlobal`). Never open TCP 8790 to `0.0.0.0/0`; restrict inbound rules to `100.64.0.0/10` (Tailscale) or your private LAN subnet.

## 5. Register and Verify Nodes

Register the compute node from the Hub with its node ID, private endpoint, trust zone, priority, and tags. The deployment may require a node credential; supply it through the secure mechanism supported by the installed CLI and keep it out of source-controlled YAML and shell history.

    kdk node add mac-m5 --url http://100.100.10.20:8790 --trust-zone private_lan --priority 10 --tags macos,omlx
    kdk node list
    kdk node test mac-m5

The command above shows the non-secret node metadata. Check kdk node --help for the full credential and optional parameter syntax.

Useful node metadata includes the endpoint, trust zone, priority, tags, workspace restrictions, and read-only status. Use a private trust zone for machines that may execute local-only tasks. Do not register an untrusted Internet endpoint as a private compute node.

## 6. Dispatch and Federated Task IDs

A task can target a specific compute node or use automatic routing when enabled:

    kdk dispatch --role coding/scout --node mac-m5 --task "Inspect module dependencies" --sync
    kdk dispatch --role coding/scout --node auto --task "Summarize the repository" --sync

Automatic routing considers node availability and load/priority information. Explicit routing is useful when a task requires a particular machine, model runtime, GPU, or local workspace.

A remote run is represented by a federated run ID in the form node:<node-id>::<remote-run-id>. The dispatcher uses this identity to route task status, wait, artifact, cancellation, and event operations to the correct node.

## 6.5 Remote Node Shell, Dedicated `ops_ssh` Key Allowlist, and Model-Less Fallback

During MCP `initialize`, the Hub gateway sends dynamic `instructions` tailored to the enabled tool groups (`core` / `workflow` / `ops`) and read-only mode so cloud AI hosts (Claude Web, ChatGPT, Gemini, Cursor, Codex, etc.) can safely operate the fleet:

1. **Zero-Model Shell Tool (`run_node_shell`)**:
   - Flat parameters: `target_node` (explicit node ID or `"local"`; `"auto"` is rejected), `command`, `reason` (persisted to the operations audit journal), and `channel` (`"agent"` | `"ssh"` | `"auto"`).
   - `channel: "agent"` (default) dispatches zero-model `general/tool_runner` (`shell_exec`), working even on compute nodes with `backends_ok=false`.
   - `channel: "ssh"` executes from the Hub via a dedicated, Hub-owned SSH key allowlist (`ops_ssh`) with `BatchMode=yes`, `IdentitiesOnly=yes`, and `StrictHostKeyChecking=yes` (`known_hosts`) for privileged OS/service changes (such as `/etc/hysteria` or `systemctl restart`). Plaintext `sudo` passwords (`sudo -S` / piped stdin) are hard-blocked.
   - Set `allow_remote_shell: false` (or `readonly_only: true`) per node in `nodes.yaml` to disable remote shell execution; `list_nodes` exposes `allow_remote_shell`, `ops_ssh_enabled`, and `backends_ok`.
2. **Ops Assistant (`ops-assistant`) & Zero-Model Approval Workflow (`ops.host-change`)**:
   - Built-in workflow `ops.host-change` runs 100% zero-model (`inspect_host` read-only probe -> `approve_change` human approval gate with scope lock -> `apply_change` + optional read-only `verify_command` -> `save_report` artifact) while keeping background scheduled patrols (`ops/operator`) strictly read-only.
3. **Model-Less Node Fallback (`backends_ok=false`)**:
   - Never pin LLM-backed roles (`ops-assistant`, `coding/reviewer`, `general/researcher`) to a `backends_ok=false` node; keep reasoning on the cloud AI or a `backends_ok=true` node and send only zero-model operations (`run_node_shell`, `general/tool_runner`, `ops.host-change`) to the target node.

### Provisioning `ops_ssh` (Coexists with `kdk_agent` Upgrades)

- **Auto-enroll an existing node via bootstrap SSH**:
  ```bash
  bash scripts/linux/setup-ops-ssh.sh enroll-hub \
    --node-id tokyo-vps --host 100.93.230.97 --user ubuntu \
    --hub-ip 100.104.252.87 --bootstrap-ssh 100.93.230.97
  ```
- **Zero-touch new node onboarding**: export the Hub public key once (`bash scripts/linux/setup-ops-ssh.sh init-hub`), pass `--ops-ssh-pubkey` and `--ops-ssh-hub-ip` (or `KDK_OPS_SSH_PUBKEY` / `KDK_OPS_SSH_HUB_IP`) to `scripts/linux/install-service.sh install` (e.g. via cloud-init), then run `setup-ops-ssh.sh enroll-hub` on the Hub to pin `known_hosts` and bind `ops_ssh` in `nodes.yaml`.
- **Alternative (keyless on Tailscale)**: enable Tailscale SSH (`tailscale up --ssh`) with an ACL permitting `tag:kdk-hub` -> `tag:kdk-vps`.
- **Zero-to-one AI-driven VPS onboarding (`bootstrap_vps_node` / `scripts/linux/bootstrap-new-node.sh`)**: supports both `auth_mode="key"` (recommended: pre-load `~/.kestreldock/secrets/kdk-hub-ops_ed25519.pub` in your VPS provider panel) and `auth_mode="password"` (one-time initial password passed strictly in memory/env, never logged or stored, with optional `disable_password_auth=true` after verifying key access). Store a reusable Tailscale auth key in Hub `~/.kestreldock/secrets/tailscale-auth-key` (mode `0600`) or `KESTRELDOCK_TAILSCALE_AUTH_KEY` for unattended tailnet join, or pass `dry_run=true` to preview all 7 steps first.

## 7. Authentication and Network Security

- Use OAuth 2.1 with PKCE for interactive clients and registered client credentials for persistent integrations where supported.
- Short-lived pairing codes can be used for client onboarding.
- The gateway master credential is a powerful administrative credential. Store it securely and rotate it when access should be revoked.
- Persisted gateway credential state is protected by restrictive file permissions. Custom MCP server and node secrets should be injected from environment variables at runtime instead of being committed in YAML.
- Expose the Hub through HTTPS and keep compute nodes on a private network such as Tailscale where possible.
- Restrict each node with an explicit workspace allowlist. A node should only expose the directories it is intended to process.
- Use the read-only MCP endpoint for clients that must not dispatch write roles.

KestrelDock also applies trust-zone checks and loop protection to federated calls. The private_lan trust zone is intended for nodes reachable through a trusted private network. Requests that would create a node routing loop are rejected rather than forwarded indefinitely.

### Hub-cached private-network upgrades

For nodes without GitHub access, set `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` on the Hub to its node-reachable Tailscale origin and `KDK_RELEASE_DOWNLOAD_HOSTS` on each node to include that Hub host. Hub then serves only its verified Release cache through short-lived node-bound HMAC URLs. The node still verifies SHA-256 and DeploymentCore still performs commit, health, fail-stop, and rollback checks.

Use an explicitly approved private listener and keep host-key verification enabled. Existing nodes that predate Hub-origin support require one authenticated out-of-band bootstrap. Follow the [Upgrade and Release Management guide](./upgrade-management.md) for the rollout and bootstrap procedure, and [Configuration](./configuration.md) for exact origin, HTTP, TTL, and redirect restrictions.

## 8. Event Reads and Network Outages

Each executing node keeps durable task state in its local SQLite database and event log. That node is the source of truth for its run history; the Hub reads remote events through federation.

When a remote node is unavailable, a federated event read reports the transport failure instead of silently claiming that the page is complete. After connectivity returns, resume from the last acknowledged event cursor (after_id). This avoids skipping or duplicating events during a paginated read.

Do not add blind automatic retries around arbitrary MCP operations. A retry of a task-creation or other side-effecting operation may duplicate work. First determine whether the remote operation completed, then resume using the task/run identifier or the last acknowledged event cursor.

## 9. Operational Checklist

- Confirm kdk serve is active on the Hub and each intended compute node.
- Confirm /health responds on the correct private or loopback address.
- From the Hub, run kdk node list and kdk node test <node-id>.
- Verify each node's trust zone, workspace allowlist, priority, and tags.
- Dispatch a read-only inspection task before enabling write workflows.
- Confirm that artifacts and federated events can be read from the Hub.
- Re-test after network, certificate, node address, or credential changes.

## Related Guides

- [Getting Started](./getting-started.md)
- [CLI Reference](./cli-reference.md)
- [Configuration](./configuration.md)
- [Upgrade and Release Management](./upgrade-management.md)
- [Architecture](../dev/architecture.md)
- [Cloudflare Tunnel and Tailscale Deployment](./cloudflare-tailscale-hub.md)
