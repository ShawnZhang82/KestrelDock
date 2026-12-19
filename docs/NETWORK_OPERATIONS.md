# KestrelDock Network Operations

This document describes the restricted fleet-operations role introduced as the P13.8 prerequisite to P14.

## Architecture status (v0.4.11)

The current v0.4.11 `ops/deployer` role, its compiled-in `NODE_IDS`/`targets()` mappings and the Google legacy-layout migration are an **interim prototype for the fixed four Linux VPS nodes only** — not the target architecture. Do not extend this prototype by appending hard-coded hosts. P13.8 (Generic Node Deployment Platform) replaces it with a registry-driven Deployment Core, standard platform adapters and tenant-scoped custom deployment strategies, with node identity resolved from the Hub node registry via versioned DeploymentProfiles. Until that migration lands, the operational instructions below remain valid for the four current VPS nodes. Do not claim the planned P13.8 features (dynamic enrollment, transport abstraction, generic adapters, custom strategies, release channels) already exist.

## Scope

The first release is a **kdk-hub-controlled Linux VPS operator**. It manages only these compiled-in nodes:

| Node | SSH identity | Deployment unit | Release root |
|---|---|---|---|
| shanghai-vps | ubuntu@100.106.33.87 | kdk.service | /opt/kestreldock |
| nanjing-vps | ubuntu@100.67.30.12 | kdk-nanjing.service | /opt/kestreldock |
| tokyo-vps | ubuntu@100.93.230.97 | kdk-tokyo.service | /opt/kestreldock |
| google-vps | GCE OS Login xiaotianzh82_gmail_com@100.87.44.91 | kdk-google-vps.service | /opt/kestreldock |

kdk-hub is the control plane and canonical development workspace. The role is disabled in the built-in role manifest and enabled only by the kdk-hub user's `~/.kestreldock/roles/overrides.yaml`. This prevents the role from becoming available automatically on every remote VPS when the package is upgraded.

The initial operator does not manage kdk-hub's own source-linked user service or mac-m5's macOS LaunchAgent. Those require separate deployment adapters and are not counted as part of the four-node Linux VPS scope.

## Role and permissions

Role ID: `ops/deployer`

- Adapter: `tool_worker`
- Data policy: `local_only`
- Sandbox: `readonly_local_only`
- Workspace write access: `none`
- Permission tier: `deploy`
- Nested agents: disabled
- Retries: zero
- Concurrency: one

The role exposes only four fixed-purpose tools:

| Tool | Purpose | Changes remote state |
|---|---|---|
| `ops_node_inventory` | SSH, systemd, health, current release and disk status | No |
| `ops_deploy_preflight` | Validate a manifest and check target service readiness | No |
| `ops_node_migrate_layout` | Plan/apply the approved Google VPS legacy-layout migration | Apply only |
| `ops_deploy_release` | Deploy one or more registered nodes using the official push/install scripts | Yes |

The role does not expose `shell_exec`, arbitrary `ssh`/ `scp`, user-selected hostnames, user-selected service names, custom tools or filesystem mutation. Hostnames, users, host-key aliases, identity paths, services, health endpoints and install roots are compiled into the adapter.

All SSH calls require BatchMode and StrictHostKeyChecking. Google VPS uses its GCE-generated HostKeyAlias and `google_compute_known_hosts` file. A missing or changed host key fails closed.

## Enabling the role on kdk-hub

The built-in `roles/ops/group.yaml` defaults to disabled. On kdk-hub only, merge the following into `~/.kestreldock/roles/overrides.yaml`:

```yaml
groups:
  ops: true
roles:
  ops/deployer: true
```

After restarting the hub's KestrelDock service, verify with:

```bash
kdk roles --group ops
```

Do not copy this override file to managed VPS nodes.

## Tool inputs

The role is invoked through the normal KDK dispatch contract. The values below are tool inputs, not shell commands.

### Inventory

```json
{
  "tool": "ops_node_inventory",
  "tool_args": {
    "node_ids": ["nanjing-vps", "tokyo-vps", "google-vps"]
  }
}
```

If `node_ids` is omitted, the inventory tool checks all four registered Linux VPS nodes.

### Google migration

Always start in plan mode:

```json
{
  "tool": "ops_node_migrate_layout",
  "tool_args": {
    "node_id": "google-vps",
    "mode": "plan"
  }
}
```

Apply requires the exact confirmation value `MIGRATE google-vps`. The migration snapshots the existing global npm package to a rollback release, backs up the systemd unit, writes the standardized unit and runs daemon-reload without stopping the current process. It does not itself upgrade the KestrelDock version. A subsequent official release install performs the controlled restart and exact-version health check.

### Release preflight

The artifact path must be repository-relative under `artifacts/deploy`, and must identify an official Linux x64 archive with its manifest:

```json
{
  "tool": "ops_deploy_preflight",
  "tool_args": {
    "artifact": "artifacts/deploy/kestreldock-v0.4.9-linux-x64.tar.gz",
    "node_ids": ["shanghai-vps", "nanjing-vps", "tokyo-vps", "google-vps"]
  }
}
```

Preflight runs the official push script in `--preflight-only` mode. It checks strict SSH access, service state, the canonical `current` working directory and CLI entry point. It does not create remote staging directories or transfer files.

### Release deployment

Deployment requires the exact confirmation string:

`DEPLOY <version> TO <comma-separated-node-ids>`

For example:

```json
{
  "tool": "ops_deploy_release",
  "tool_args": {
    "artifact": "artifacts/deploy/kestreldock-v0.4.9-linux-x64.tar.gz",
    "node_ids": ["shanghai-vps"],
    "confirmation": "DEPLOY 0.4.9 TO shanghai-vps"
  }
}
```

Deploy serially. Use one canary node first, verify its exact version and commit through `ops_node_inventory`, then deploy the remaining nodes in separate calls. The official installer verifies the artifact again on the target, uses an immutable release directory and atomically switches `current`; it restores the previous symlink and restarts the previous release when restart or exact-version health verification fails.

## Release preparation

From the canonical KestrelDock repository on kdk-hub:

```bash
npm run typecheck
npm run deploy:test
npm run build
npm run deploy:build
npm run deploy:verify -- --artifact artifacts/deploy/<linux-x64-artifact>
```

The GitHub Release process remains the source of published version artifacts. Never deploy an unverified local build or a manifest whose checksum/commit does not match the archive.

## Audit and limitations

Each tool writes a bounded Markdown artifact to the KDK run record. Deployment output includes node IDs, version, tool outcome and health evidence. SSH stderr and output are bounded and secrets must not be copied into reports.

The exact confirmation string is a second execution guard, not a substitute for a future proposal-scoped, authenticated human-approval workflow. Extending this role to hub self-updates, macOS LaunchAgents, arbitrary services, OS configuration or a broader node fleet requires additional adapters, tests and approval policy. It must not be implemented by adding general shell access.
