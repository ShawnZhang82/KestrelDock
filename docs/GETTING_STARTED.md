# KestrelDock — Getting Started

KestrelDock is a Cloud-Steered, Local-Docked Multi-Agent Control Plane (MCP Dispatcher).

- Package name: `kestreldock`
- Binaries: `kdk` and `kestreldock` (both point to the same CLI entry point)
- Version: `0.4.7`
- Runtime dependencies: 5
- Node.js requirement: **>= 22.5.0**

Three distinct steps are covered below — do not confuse them:

1. **Install the CLI** — get the `kdk` / `kestreldock` command on your machine.
2. **Connect an MCP client** — wire a local stdio MCP client (e.g. an editor or agent host) to KestrelDock via `kdk install mcp`.
3. **Run the hub** — start the remote HTTP gateway with `kdk serve` (default `127.0.0.1:8790`).

## Prerequisites

- Node.js **>= 22.5.0** (check with `node --version`).
- npm (bundled with Node.js).
- Git (only needed for the source-install path).
- A local stdio MCP client if you plan to connect one (step 2).

## Step 1 — Install the CLI

### Option A: Install from the v0.4.7 release tarball

Download the release artifact `kestreldock-0.4.7.tgz` from the v0.4.7 release, then install it globally from the local tarball path:

```bash
npm install -g ./kestreldock-0.4.7.tgz
```

> Note: the package is distributed as a release tarball. It is **not** claimed to be published on the npm registry, so install it from the local tarball path (or from source, below).

### Option B: Install from source

```bash
git clone <repository-url> kestreldock
cd kestreldock
npm install
npm run build
npm link
```

`npm link` puts both `kdk` and `kestreldock` on your `PATH`.

## Step 2 — Connect an MCP client (local stdio)

`kdk install mcp` registers KestrelDock as a local stdio MCP server in your MCP client configuration. Run it once per client/machine:

```bash
kdk install mcp
```

This step only touches the client-side MCP wiring; it does not start any network listener.

## Step 3 — Run the hub (remote HTTP gateway)

Start the remote HTTP gateway:

```bash
kdk serve
```

- Default bind address: `127.0.0.1`
- Default port: `8790`
- Reachable locally at `http://127.0.0.1:8790`

For remote/edge deployments (Cloudflare Tunnel, Tailscale), see [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md).

## Minimal verification

```bash
# 1. CLI is installed and reports its version
kdk --version

# 2. Initial health/status check of the local dispatcher
kdk status

# 3. MCP client wiring was written
kdk install mcp

# 4. Gateway responds on the default address
kdk serve &
curl -fsS http://127.0.0.1:8790/health
```

`kdk status` is the recommended first check after installation: it verifies the local dispatcher configuration and reports what is running.

## Authentication overview

Authentication is covered in the configuration and hub docs; the mechanisms are:

- **Gateway master credential** — for the local/remote HTTP gateway.
- **OAuth 2.1** — for client authorization flows.
- **Pairing code** — for pairing new nodes/clients.
- **Client ID / Secret** — for registered OAuth clients.

See [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) for hub networking and credential handling, and the planned [CONFIGURATION.md](CONFIGURATION.md) for full configuration details.

## Troubleshooting / FAQ

**`kdk: command not found`**
The global bin directory is not on your `PATH`. Re-run `npm install -g ./kestreldock-0.4.7.tgz` (or `npm link` from source) and check `npm bin -g` / `npm prefix -g`.

**Node version errors (`engines` mismatch)**
KestrelDock requires Node.js >= 22.5.0. Run `node --version` and upgrade Node if needed (e.g. via `nvm install 22`).

**Port 8790 already in use**
Another process holds the default gateway port. Stop it, or check what is listening (`lsof -i :8790` on macOS/Linux) before starting `kdk serve` again.

**MCP client does not see KestrelDock tools**
Re-run `kdk install mcp`, then restart your MCP client so it reloads its server configuration.

**Gateway unreachable from another machine**
The default bind is `127.0.0.1`, which is loopback-only. Use a tunnel/mesh (see [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md)) or rebind the gateway as described in the planned [CONFIGURATION.md](CONFIGURATION.md).

## Next steps

- Full command reference: [CLI_REFERENCE.md](CLI_REFERENCE.md) *(planned)*
- Configuration details: [CONFIGURATION.md](CONFIGURATION.md) *(planned)*
- Multi-node federation: [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) *(planned)*
- Development workflow: [DEVELOPMENT.md](DEVELOPMENT.md) *(planned)*
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Documentation index: [README.md](README.md)
