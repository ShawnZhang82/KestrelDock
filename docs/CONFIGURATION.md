# Configuration Reference

[English](./CONFIGURATION.md) | [简体中文](./CONFIGURATION.zh-CN.md) · [← Documentation Map](./README.md)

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
| ~/.kestreldock/nodes.yaml | Federated node registry. |
| ~/.kestreldock/gateway.yaml | Gateway identity and credential state. |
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

### Gateway, nodes, and workspace policy

| Variable | Purpose |
| --- | --- |
| KESTRELDOCK_NODES_FILE | Override the federated node registry file. |
| KESTRELDOCK_GATEWAY_FILE | Override the gateway settings file. |
| KESTRELDOCK_GATEWAY_TOKEN | Supply or override the gateway master credential at runtime. |
| KESTRELDOCK_NODE_ID | Override the local node identity. |
| KESTRELDOCK_ALLOWED_WORKSPACES | Define the workspace roots that local task execution may access. |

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

For remote access, pair the gateway's credential model with a private network or a properly configured HTTPS tunnel. See [Cloudflare and Tailscale Hub](./CLOUDFLARE_TAILSCALE_HUB.md) for deployment and network details.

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

- [Getting Started](./GETTING_STARTED.md)
- [CLI Reference](./CLI_REFERENCE.md)
- [Multi-Node Federation](./MULTI_NODE_FEDERATION.md)
- [Architecture](./ARCHITECTURE.md)
- [Cloudflare and Tailscale Hub](./CLOUDFLARE_TAILSCALE_HUB.md)
