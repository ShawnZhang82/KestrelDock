# KestrelDock — 5-Minute Getting Started

[English](./getting-started.md) | [简体中文](./getting-started.zh-CN.md) · [← Docs Index](../README.md)

Pick the **one path** that matches your goal — you can be up and running in under 5 minutes:

- **Path A (Recommended for newcomers)**: Personal AI Workbench in the Web Dashboard (live token streaming, `#` local projects, unified diff & 1-click rollback).
- **Path B**: Wire KestrelDock as a local stdio MCP server for Claude, Cursor, Antigravity, Gemini CLI, or Kimi.
- **Path C (Advanced)**: Run the Streamable HTTP gateway & star-topology multi-node federation across laptops and VPS hosts.

---

## Step 0 — Install KestrelDock (All Paths)

### Option A: One-Line Auto-Installer (Recommended)

Automatically checks or installs Node.js 22+ (`>= 22.5.0`), verifies SHA-256 checksums, installs into a managed Watchdog layout, and adds `kdk` / `kestreldock` shims (no `sudo` or Administrator required):

**Linux / macOS** (`~/.local/share/kestreldock`):

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows PowerShell** (`%LOCALAPPDATA%\KestrelDock`):

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> Useful flags: `--install-service` / `-InstallService` (optional background gateway; port `8790` stays closed by default), `--version vX.Y.Z`, `--from-dir <dir>`, `--dry-run`, or `KDK_GH_PROXY=<mirror>`.

### Option B: npm Tarball or Source Build (Node.js 22.5+ required)

```bash
# Prebuilt release tarball
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz

# Or from source
git clone https://github.com/ShawnZhang82/KestrelDock.git && cd KestrelDock
npm install && npm run build && npm install -g . --omit=dev
```

---

## Path A — Personal AI Workbench (Web Dashboard in 60 Seconds)

### 1. Launch and open in your browser

```bash
kdk web --open
```

Opens `http://127.0.0.1:8787` (loopback-only by default).

### 2. Connect your first model in 1 step

On first run, if no live model backend is configured yet, the **3-Step Quick Setup Wizard** opens automatically:

- **Cloud API (Fastest)**: Choose DeepSeek, OpenAI, Google Gemini, OpenRouter, NVIDIA NIM, Groq (or any OpenAI-compatible URL) → paste **1 API key** → click **Test & Activate**. KestrelDock verifies connectivity, picks a recommended model, and binds core slots automatically.
- **Local Free Models**: If **Ollama (`11434`)**, **oMLX (`8800`)**, **LM Studio (`1234`)**, **llama.cpp (`8080`)**, or **vLLM (`8000`)** is running locally, the wizard auto-detects it and shows a 1-click **Connect** button.
- **Prefer the terminal?** Run the same 60-second flow in your shell:
  ```bash
  kdk setup
  ```

### 3. Start working right away

- **Chat immediately**: `general-assistant` is ready with starter prompt chips and live token-level Markdown streaming.
- **Attach local projects (`#`)**: Link a local codebase or folder; file edits automatically produce `artifacts/changes.diff` with conflict-checked **one-click rollback** in the preview drawer.
- **Interactive Tour & Concept Cheatsheet**: Click **`? Guide`** in the top bar anytime to replay the 30-second spotlight walkthrough, reopen the Setup Wizard, or open the 4-concept cheatsheet.
- **Simple vs Pro Mode**: Starts in clean **Simple Mode**; toggle **Pro Mode** in the top bar whenever you want Fleet Ops, Task Audit, External CLI Workers, or Role Blueprints.

---

## Path B — Connect Local MCP Clients (Claude / Cursor / Antigravity / Gemini / Kimi)

```bash
# Preview target client config files
kdk install mcp --dry-run

# Register KestrelDock stdio MCP server (no network ports opened)
kdk install mcp
```

Restart your MCP client afterward to load KestrelDock tools.

---

## Path C — Remote HTTP Gateway & Multi-Node Federation (Optional)

```bash
# Start Streamable HTTP MCP gateway on 127.0.0.1:8790
kdk serve

# Generate a 2-minute one-time pairing code
kdk pair

# Register a remote compute node on your Hub
kdk node add mac-m5 --url http://100.x.y.z:8790 --token <remote-token> --allow-private-http

# Verify fleet connectivity and version alignment
kdk fleet verify
```

Before exposing `kdk serve` beyond loopback, read [Multi-Node Federation](./multi-node-federation.md) and [Cloudflare & Tailscale Hub](./cloudflare-tailscale-hub.md).

---

## Instant Health Check & FAQ

Run the built-in diagnostic check anytime:

```bash
kdk doctor
```

It checks Node.js version, data directory permissions, **real model reachability** (detecting unreachable profile placeholders), local `git`/`rg` tools, service ports, and MCP client wiring, printing copyable fix commands for every warning.

- **`kdk: command not found` (Linux / macOS)**: Add `$HOME/.local/bin` to your shell profile and reopen your terminal.
- **Windows PowerShell blocks `kdk.ps1`**: Run once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- **Chat shows `ECONNREFUSED 127.0.0.1:8080`**: No local model server is running on the default placeholder port. Click **Open Quick Setup Wizard** on the error recovery card or run `kdk setup`.
- **Port 8787 or 8790 already in use**: Pass `--port <num>` (e.g. `kdk web --port 8788`).

---

## Next Steps

- [Web Dashboard Guide](./dashboard-guide.md) — Simple/Pro modes, Setup Wizard, Guided Tour, streaming, rollback, and all 6 workspaces
- [Models & External Workers](./models-and-workers.md) — multi-key pools, CLI/ACP workers, and 3-tier health
- [Roles & Workflows](./roles-and-workflows.md) — built-in roles, specialist handoff, teams, and DAG workflows
- [Multi-Node Federation](./multi-node-federation.md) · [Upgrade & Release Management](./upgrade-management.md)
- [CLI Reference](./cli-reference.md) · [Configuration](./configuration.md) · [Troubleshooting](./troubleshooting.md)
