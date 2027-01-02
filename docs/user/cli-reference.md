# CLI Reference

[English](./cli-reference.md) | [简体中文](./cli-reference.zh-CN.md) · [← Documentation Map](../README.md)

This guide groups the KestrelDock command line into service, role, node, data, project, task, and review workflows. Both command aliases, kdk and kestreldock, invoke the same CLI.

## 1. Local MCP and Services

| Command | Purpose |
| --- | --- |
| kdk mcp | Run the local stdio MCP server for a desktop or local agent client. |
| kdk serve | Run the remote Streamable HTTP MCP gateway. Default bind: 127.0.0.1:8790. |
| kdk web | Run the web dashboard. Default bind: 127.0.0.1:8787. |
| kdk status | Inspect the local dispatcher, profile, worker health, and task state. |

The local MCP server and remote gateway are separate entry points. Installing a client integration with kdk install <client> writes local stdio client configuration; it does not start kdk serve.

## 2. Roles and Workers

| Command | Purpose |
| --- | --- |
| kdk roles | List roles and their groups. |
| kdk group | Inspect or manage role groups. |
| kdk role | Inspect, validate, or manage an individual role. |
| kdk worker list | List built-in and configured external CLI workers. |
| kdk mcp-server list | List configured MCP servers and their available tools. |

Role packs define the task prompt, skills, tool permissions, execution policy, and expected result schema. Use the role listing before dispatching a task to confirm the group/role name.

## 3. Nodes and Client Access

| Command | Purpose |
| --- | --- |
| kdk node list | List the local node and registered remote compute nodes. |
| kdk node add <id> --url <url> | Register a remote node. |
| kdk node test <id> | Probe a registered node. |
| kdk node restart <id> | Gracefully restart a remote node through its authenticated operations endpoint. |
| kdk pair | Create a short-lived pairing code for a client flow. |
| kdk token show | Display the local gateway master credential. |
| kdk token rotate | Rotate the gateway master credential and invalidate prior sessions. |
| kdk client create --name <name> | Create a named OAuth client. |
| kdk client list | List registered OAuth clients. |
| kdk client revoke <client-id> | Revoke a registered client. |

A node registration may also require a deployment-specific node credential. Supply it through the secure runtime mechanism configured for that deployment; do not paste credentials into shell history or documentation. Run kdk node --help for the exact parameters supported by the installed version.

Use pairing codes for interactive onboarding and registered OAuth clients for persistent client identities. Network exposure and credential handling are described in the [multi-node gateway guide](./cloudflare-tailscale-hub.md).

### Fleet release and recovery commands

| Command | Purpose |
| --- | --- |
| `kdk update` (alias: `kdk upgrade`) | Upgrade KestrelDock on this node. Auto-detects node role (`hub` / `member` / `standalone`) to recommend Hub-managed vs direct GitHub upgrade, and lets interactive users choose manually (`--source auto\|hub\|github`, `--check`, `--version vX.Y.Z`, `--scope self\|hub\|nodes\|all`, `--no-restart`, `-y`, `--json`). |
| kdk fleet status --refresh | Inspect Hub/node health, versions, and readiness with fresh probes. |
| kdk fleet verify | Verify fleet health and version alignment. |
| kdk fleet sync --target <id> --tag vX.Y.Z --dry-run | Preview one node's Release plan; dry-run is the default. |
| kdk fleet sync --target <id> --tag vX.Y.Z --apply | Apply a reviewed node rollout through DeploymentCore. |
| kdk fleet sync --target <id> --tag vX.Y.Z --force | Include an explicit same-version or downgrade recovery in the plan; use only after review. |

`fleet sync` upgrades compute nodes, not the Hub itself (for nodes + Hub together, use `/api/system/upgrade` `scope: 'all'` or the Dashboard Upgrade wizard). Start with a canary and verify version, commit, managed runtime, and previous Release before continuing. See [Upgrade and Release Management](./upgrade-management.md) for Hub-cache configuration, offline bootstrap, and recovery procedures.

### Fleet Ops Status & Autonomy Commands (`kdk ops`)

| Command | Purpose |
| --- | --- |
| `kdk ops status` (or `kdk ops`) | Read the fleet ops snapshot: Hub health/version and per-node online status, version, pressure level, circuit state, and managed flag. Without `ops-hub.yaml`, uses the local-direct view and notes it. |
| `kdk ops status --refresh` | Force-refresh probes before reading the fleet snapshot. |
| `kdk ops status --json` | Emit the snapshot as JSON for scripts. |
| `kdk ops autonomy` | Show `ops-autonomy.yaml` policy (`auto` per action, default policy) and circuit-breaker states; `--json` emits full policy and circuits. |
| `kdk ops ledger [--limit N]` | List recent autonomy ledger entries (action, target node, decision, execution status). `--limit` defaults to 20 (integer 1–100); supports `--json`. |

All of these are read-only status queries — they never restart nodes or enable ops schedules.

## 4. Local Tools, Assets, and Retention

| Command | Purpose |
| --- | --- |
| kdk tool list | List custom local tools. |
| kdk tool show <name> | Show one custom tool. |
| kdk tool remove <name> | Remove a custom tool. |
| kdk outputs | Inspect task output locations. |
| kdk assets list | List stored task assets. |
| kdk assets show <asset-id> | Inspect one asset. |
| kdk assets verify | Verify stored asset integrity. |
| kdk assets duplicates | Find duplicate assets. |
| kdk storage status | Inspect storage usage and status. |

Single-node retention commands:

- kdk retention status
- kdk retention plan
- kdk retention run --dry-run (default preview); add --apply to move eligible files into recovery quarantine.
- kdk retention purge (default preview); add --apply to permanently delete expired quarantine payloads after integrity checks.
- kdk retention restore
- kdk retention pin
- kdk retention unpin

Fleet retention commands are separate subcommands:

- kdk retention fleet status
- kdk retention fleet plan
- kdk retention fleet policy get <node-id>
- kdk retention fleet policy set <node-id> ...
- kdk retention fleet policy clear <node-id>

Review a retention plan before applying destructive cleanup. Use asset verification when diagnosing missing or corrupted task outputs. See [Data Assets](../dev/observability-assets-and-lifecycle.md) for artifact and asset details.

## 5. Projects

Project commands manage durable workspaces and their lifecycle:

- kdk project list
- kdk project add
- kdk project create
- kdk project attach
- kdk project show <project-id>
- kdk project edit <project-id>
- kdk project promote <project-id>
- kdk project archive <project-id>
- kdk project unarchive <project-id>
- kdk project delete <project-id>

Use projects for work that needs a persistent workspace and context across multiple sessions. Use a session for short-lived tasks that do not need a managed project record.

## 6. Task Dispatch and Tracking

A basic synchronous task flow:

    kdk dispatch --role coding/scout --task "Map the module dependencies" --sync
    kdk tasks
    kdk logs <run-id>

Use kdk dispatch to select a role and provide a task description. The optional node selection can target a registered node or use automatic routing where enabled. The returned run ID is used by task, log, artifact, and cancellation operations.

- kdk tasks lists recent tasks and their status.
- kdk logs <run-id> inspects task logs.
- kdk cancel <run-id> requests task cancellation.

Some dispatches use a model-backed agent or an external CLI worker. Local status, configuration, asset, and metadata commands primarily inspect or manage local KestrelDock state.

## 7. Writer Review and Approval

Writer changes are produced in an isolated Git worktree. Inspect the patch before approving it:

    kdk diff <run-id>
    kdk review-patch <run-id>
    kdk approve <run-id> --note "Reviewed and accepted"

Reject a patch that should not be merged:

    kdk reject <run-id> --note "Needs changes"

Approval applies the prepared patch to its source workspace after a clean apply check. It is a write operation; review the changed-file list and diff before approving.

## 8. Benchmarking and Client Integration

- kdk benchmark runs the available hardware or worker benchmark flow.
- kdk install <client> registers the local stdio MCP integration for a supported client.
- kdk uninstall <client> removes that client integration.
- kdk antigravity-config manages the Antigravity plugin configuration helper.

Supported client targets include antigravity, gemini, claude, cursor, kimi, kimi-code, and mcp. These commands configure a local client; they do not expose a remote gateway.

## Related Guides

- [Getting Started](./getting-started.md)
- [Configuration](./configuration.md)
- [Multi-Node Federation](./multi-node-federation.md)
- [Upgrade and Release Management](./upgrade-management.md)
- [Architecture](../dev/architecture.md)
- [Agent Workflows](../dev/workflow-platform-design.md)
- [Agent Registry](../dev/agent-runtime-and-registry.md)
