# KestrelDock — Getting Started

[English](./getting-started.md) | [简体中文](./getting-started.zh-CN.md)

KestrelDock is a Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane (MCP Dispatcher).

- Package name: `kestreldock`
- Binaries: `kdk` and `kestreldock` (both point to the same CLI entry point)
- Current version: see [`package.json`](../../package.json) and [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases)
- Runtime dependencies: 5
- Node.js requirement: **>= 22.5.0** (required for built-in `node:sqlite`)

Four distinct steps are covered below — run only what you need:

1. **Install the CLI** — install `kdk` / `kestreldock` on Linux, macOS, or Windows.
2. **Connect a local MCP client** — wire a local stdio MCP client (e.g. Antigravity, Gemini CLI, Claude, Cursor, Kimi) via `kdk install mcp`.
3. **Open the Web Dashboard** — launch the local Control Plane v2 UI with `kdk web` (`http://127.0.0.1:8787`).
4. **Run the remote gateway & federation (optional)** — start `kdk serve` (`127.0.0.1:8790`) to accept remote MCP clients or join a multi-node fleet.

## Prerequisites

- **One-line auto-installer (recommended):** No manual Node.js setup required — the installer automatically checks and installs Node.js 22+ (`>= 22.5.0` with `node:sqlite`) if missing.
- **Manual / source install:** Node.js **>= 22.5.0** (check with `node -v`), npm, and Git (only for source builds).
- A local stdio MCP client if you plan to connect one in Step 2.

## Step 1 — Install the CLI

### Option A: One-line auto-install (Recommended)

The official installers automatically detect your OS and CPU architecture, verify or install Node.js 22+, resolve the latest GitHub Release (`kestreldock-v<TAG>-universal.tar.gz`), enforce SHA-256 checksum & symlink checks, install into a managed release layout (`releases/<TAG>` + atomic `active-release.json` + Watchdog launcher), and add `kdk` / `kestreldock` shims (no `sudo` or Administrator elevation required).

**Linux / macOS** (`~/.local/share/kestreldock`):

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows (PowerShell 5.1 / 7+)** (`%LOCALAPPDATA%\KestrelDock`):

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

Useful installer options:

- Configure & start managed background service (port `8790` stays closed unless set): `--install-service` (bash) / `-InstallService` (PowerShell)
- Preview without changing anything: `--dry-run` (bash) / `-DryRun` (PowerShell)
- Pin a specific release: `--version vX.Y.Z` / `-Version vX.Y.Z`
- Custom managed root or offline directory: `--install-root <dir>` / `--from-dir <dir>` (bash), `-InstallRoot <dir>` / `-FromDir <dir>` (PowerShell)
- Force reinstall or fall back to legacy global npm: `--force` / `--legacy-global` (bash), `-Force` / `-LegacyGlobal` (PowerShell)
- Auto-restart active services after update: `--restart` / `-Restart`
- Mirror / proxy acceleration: set `KDK_GH_PROXY` (for example `KDK_GH_PROXY=https://ghfast.top/`)

> **Service management note:** Use `scripts/linux/install-service.sh` (`install | migrate-managed | start | stop | status | uninstall`, supporting `systemd --user`, `--system`, and macOS `LaunchAgents`) on Linux/macOS, and `scripts/windows/install-service.ps1` (which now defaults to the managed `%LOCALAPPDATA%\KestrelDock` Watchdog layout) on Windows. Native Windows hosts automatically select the `windows-generic` profile with the zero-dependency `windows_restricted` sandbox. If you plan to run Linux `.sh` custom tools or workflows (such as `topic-to-narrated-video`), installing inside **WSL2 (Ubuntu)** using `install.sh` gives full Linux parity.

### Option B: Direct npm install from GitHub Releases

If Node.js 22.5+ is already installed, install any release tarball directly from [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases):

```bash
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz
```

Replace `vX.Y.Z` and `X.Y.Z` with the selected Release tag and version.

### Option C: Install from source

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm install -g . --omit=dev
```

## Step 2 — Connect a local MCP client (stdio)

`kdk install mcp` registers KestrelDock as a local stdio MCP server in your client configuration. Supported targets include `antigravity`, `gemini`, `claude`, `cursor`, `kimi`, `kimi-code`, and `mcp`:

```bash
# Preview target config files without writing
kdk install mcp --dry-run

# Write local stdio MCP configuration
kdk install mcp
```

This step only updates client-side MCP wiring; it does not open any network port.

## Step 3 — Launch the Web Dashboard Control Plane v2

Start the loopback-only Web Dashboard to manage roles, workers, model backends, workflows, and fleet nodes visually:

```bash
kdk web
```

- Default URL: `http://127.0.0.1:8787`
- Key workspaces (6 top-level v3 workspaces):
  - **Conversation** — chat with `general-assistant` (it automatically asks `ops-assistant` to answer KDK ops questions in the same thread, or select `ops-assistant` directly).
  - **Agents & Teams** — manage daily assistants, subagents, role blueprints (7 domain groups, 19 built-in roles), teams, schedules, and version governance.
  - **Models & Settings** — model/key pools, external CLI/ACP workers (Claude Code, Codex, Kimi, Hermes, Gemini CLI, etc.; `pi_worker` is optional and not installed by default), and MCP servers.
  - **Workflows** — workflow tabs and Studio editor for versioned DAG workflows, inline approvals, and `.kdkwf` Bundle import/export.
  - **Work & Tasks** — paginated task/session tables (10 rows per page default), task diff approvals, safe session deletion, and project tabs.
  - **Nodes & Ops** — Hub Node Switcher, 3-tier health matrix, Hub-cached / signed-URL managed upgrades, and Fleet Verify.

## Step 4 — Run the remote HTTP gateway & federation (optional)

Start the native Streamable HTTP MCP gateway (`/mcp` and `/mcp/ro`):

```bash
kdk serve
```

- Default bind address: `127.0.0.1`
- Default port: `8790`
- Health check: `http://127.0.0.1:8790/health`

To expose the gateway safely or connect multiple machines into a star-topology fleet:

```bash
# Generate a 2-minute one-time pairing code for OAuth 2.1 / remote login
kdk pair

# Register a remote compute node on your Hub
kdk node add mac-m5 --url http://100.x.y.z:8790 --token <remote-token> --allow-private-http

# Verify all fleet nodes are online and version-aligned
kdk fleet verify
```

See [MULTI_NODE_FEDERATION.md](./multi-node-federation.md) and [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md) before exposing `kdk serve` beyond loopback.

## Minimal verification

```bash
# 1. Confirm kdk is on PATH and inspect local dispatcher, profile, and worker status
kdk status

# 2. List built-in domain role groups (7 groups, 19 roles) and external worker presets
kdk roles
kdk worker presets

# 3. Verify gateway health (when kdk serve is running)
curl -fsS http://127.0.0.1:8790/health

# 4. Run safe read-only ops checks
kdk hygiene --dry-run
kdk workflow list
```

## Authentication overview

- **Gateway master credential** — Bearer token persisted in `~/.kestreldock/gateway.yaml` (`kdk token show | rotate`).
- **OAuth 2.1 & Pairing code** — interactive client login via 2-minute one-time pairing codes (`kdk pair [--read-only]`).
- **Client ID / Secret** — persistent OAuth credentials for web/cloud MCP clients (`kdk client create | list | revoke`).
- **Read-only isolation** — `/mcp/ro` restricts clients to read-only operations and blocks write roles.

See [CONFIGURATION.md](./configuration.md) and [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md) for full credential and network policy details.

## Troubleshooting / FAQ

**`kdk: command not found` (Linux / macOS)**
The directory containing the managed CLI shim is not on your `PATH`. The default is `$HOME/.local/bin`; add it to your shell profile and re-open the terminal. For a legacy global npm installation, run `npm prefix -g` and ensure `<prefix>/bin` is exported instead.

**PowerShell blocks running `kdk` on Windows**
If Windows reports that running `kdk.ps1` is disabled by execution policy, run once in PowerShell:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

**Node.js version errors or `node:sqlite` missing**
KestrelDock requires Node.js **>= 22.5.0**. Check `node -v` and upgrade via the one-line installer, `brew install node@22`, `nvm install 22`, or `winget install OpenJS.NodeJS.LTS`.

**Port 8790 or 8787 already in use**
Another process holds the default gateway (`8790`) or dashboard (`8787`) port. Pass `--port <num>` or check listeners (`lsof -i :8790` on macOS/Linux, `netstat -ano | findstr 8790` on Windows).

**MCP client does not see KestrelDock tools**
Re-run `kdk install mcp`, then fully restart your MCP client so it reloads its server configuration.

**Gateway unreachable from another machine**
`kdk serve` binds to `127.0.0.1` by default. Use Tailscale, Cloudflare Tunnel, or a TLS reverse proxy — see [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md).

## Next steps

- Full CLI command reference: [CLI_REFERENCE.md](./cli-reference.md)
- Configuration & credentials: [CONFIGURATION.md](./configuration.md)
- Multi-node federation: [MULTI_NODE_FEDERATION.md](./multi-node-federation.md)
- Upgrade and recovery: [UPGRADE_MANAGEMENT.md](./upgrade-management.md)
- Agent workflows & portable bundles: [AGENT_WORKFLOWS.md](../dev/workflow-platform-design.md)
- Data assets & lifecycle: [DATA_ASSETS.md](../dev/observability-assets-and-lifecycle.md) · [LIFECYCLE.md](../dev/observability-assets-and-lifecycle.md)
- System architecture: [ARCHITECTURE.md](../dev/architecture.md)
- Development & release workflow: [DEVELOPMENT.md](../dev/development.md)
- Documentation index: [README.md](../README.md)
