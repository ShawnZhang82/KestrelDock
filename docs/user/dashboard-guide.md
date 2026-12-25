# Web Dashboard Control Plane Guide

[English](./dashboard-guide.md) | [简体中文](./dashboard-guide.zh-CN.md) · [← Documentation Index](../README.md)

The KestrelDock Web Dashboard is a zero-bundler bilingual control plane for managing sessions, roles, agents, workflows, model pools, external workers, federated nodes, and fleet upgrades.

## 1. Launch and Access

```bash
# Default local loopback (recommended for personal use)
kdk web

# Custom port
kdk web --port 8787
```

Open `http://127.0.0.1:8787` in your browser. Use the language toggle in the top bar to switch between **English** and **简体中文** at any time.

> **Security note:** Keep `kdk web` bound to `127.0.0.1` and access remote Hubs over SSH port forwarding (`ssh -L 8787:127.0.0.1:8787 user@hub`) or an authenticated tunnel. When remote access (`allowRemote=true`) is enabled, `/api/*` endpoints enforce Bearer authentication and platform-operator ACLs.

## 2. Top Bar & Hub Node Switcher

- **Hub Node Switcher**: Switch between **Fleet Overview** and any registered federated node (`kdk-hub`, Linux VPS nodes, Windows nodes, macOS nodes) to inspect live health, capabilities, metrics, and logs. Changing the selected node is strictly a view context — it never changes authorization or permissions.
- **Release Update Badge**: Automatically shows an indicator when a newer GitHub Release is available.

## 3. Navigation Domains

### Sessions (`Session Hub`)
- Groups work into **Pinned**, **Daily Sessions**, **Project Sessions**, and **Archived**.
- Click any session to inspect its conversational timeline, task run status, fulfillment badges (`complete`, `partial`, `context_only`), and generated artifacts.
- Use **Continue in Session** to dispatch follow-up tasks with session context, or **Promote to Project** to convert a daily session into a dedicated workspace project under `~/.kestreldock/projects/`.
- **Delete & Clean Files** removes the session and quarantines its run files, artifacts, output mirrors, logs, and transcripts while retaining detached task/event records. **Permanently Delete** also removes session-owned database records; those records cannot be restored.
- Both deletion modes preview task/file/byte counts, reject active or pending-approval work, and preserve project sources and workflow-referenced artifacts. Files enter the existing Lifecycle quarantine and can be restored until the configured purge expiry. Sessions pinned to another node reject file cleanup rather than claiming remote deletion.

### Roles & Agents (`Agent Studio`)
- **Role-First Workspace**: Browse all 7 built-in domain groups (18 roles) and user-defined roles in `~/.kestreldock/roles/`, inspect their permission tier, sandbox profile, `data_policy`, and bound worker allowlists.
- **Promote Role → Agent**: Promote any role into a versioned custom Agent when you need SemVer release pinning, canary percentage rollouts, or rollback.
- **Governance Panel** *(collapsible)*: Manage Agent SemVer releases (`register`, `activate`, `rollback`, `deprecate`), configure staged rollout cohorts, and test routing decisions with the interactive **Route Simulator**.

### Workflows (`Workflow Studio`)
- Browse built-in templates and published workflows, or create multi-stage DAGs starting from canonical `Role` bindings (`node.roleId`).
- Inspect the auto-laid-out **SVG DAG** graph, validate stage contracts in real time, and manage `draft → publish → rollback` versions.
- **Fleet Readiness & Tool Sync**: View per-node dependency diffs (`binary.*`, `tool.custom.*`, `font.cjk`, worker readiness), sync Hub custom tools to nodes (`sync-tools`), or pull node-developed tools back to Hub (`pull-tool`).
- **Share & Import (`.kdkwf`)**: Export secret-scanned portable bundles or import external bundles through the 3-step quarantine review wizard (code inspection → egress review → capability preflight).
- **Run Console**: Submit parameterized runs, track per-stage worker/fulfillment badges, inspect artifact lineage, and approve or reject human-in-the-loop quality gates.

### Nodes & Upgrades (`Node Ops`)
1. **Health & Circuits**: View every node's online status, version drift, circuit breaker state, and **3-Tier Readiness Badges**:
   - **Node**: `Ready` / `Degraded` / `Offline`
   - **Tool**: `Verified` / `Degraded` / `Busy` / `Unavailable` / `Untested`
   - **Worker**: `Verified` / `Unverified` / `Degraded` / `Unavailable` / `Not Required`
   - Reset tripped circuit breakers with one click (**Reset Circuit & Re-probe**).
2. **Release Upgrade**: Check latest GitHub Release, preview the per-node rollout plan (`federation_agent` vs protected dev nodes), and execute confirmed canary/fleet upgrades.
3. **Sync Plan & Capabilities**: Preview fleet sync plans, inspect `NodeCapabilitySnapshotV1` probes, and run the interactive **Capability Matcher** against your fleet.

### Models & Workers
- **Models & API Keys**: Configure `~/.kestreldock/backends.yaml` (`0600`), add multi-key pools (NVIDIA NIM, Groq, OpenAI-compatible, oMLX, vLLM, Ollama), toggle individual models on/off, configure fallback chains, and trigger on-demand inference verification probes.
- **External Workers**: Register and configure external CLI/ACP agents (Claude Code, Codex, Kimi, Hermes, Gemini CLI), choose inference modes (`kdk_backend`, `local_backend`, `self_managed_cloud`), view L1/L2/ACP auth status & cooldown timers, and run on-demand **L3 Live Smoke Tests**.

### Tasks, Approvals & Operations
- **Tasks & Writer Approvals**: Inspect diffs (`patch.diff`) from isolated worktree Writer runs and click **Approve** or **Reject**.
- **Operations & Incidents**: View deduplicated operational incidents, structured logs, metrics, and guarded remediation proposals.

## Related Guides

- [Getting Started](./getting-started.md)
- [Models & External Workers](./models-and-workers.md)
- [Roles & Workflows](./roles-and-workflows.md)
- [Upgrade & Release Management](./upgrade-management.md)
- [Troubleshooting](./troubleshooting.md)
