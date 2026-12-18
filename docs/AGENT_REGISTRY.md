# KestrelDock Agent Registry

## Purpose

The Agent registry provides stable, versioned logical Agent identities. An Agent references one canonical Role; it does not duplicate or grant execution permissions. Tool access, permission tier, backend/worker selection, data policy, sandbox profile and write access continue to be owned and enforced by the existing Role/Worker registries.

## Registry file

The default file is `~/.kestreldock/agents.yaml`. Set `KESTRELDOCK_AGENTS_FILE` to use another path. The file is optional: when absent, role-derived Agent aliases are generated automatically.

```yaml
version: 1
agents:
  research_assistant:
    id: research_assistant
    version: 1.2.0
    owner: research-team
    role: general/tool_runner
    enabled: true
    description: Research and repository inspection agent
    compatibility:
      platforms: [linux, darwin]
      architectures: [x64, arm64]
```

## Fields

| Field | Meaning |
|---|---|
| `id` | Custom Agent ID, a lowercase slug. Built-in and role-derived IDs use reserved namespaces. |
| `version` | Strict Semantic Versioning 2.0 version. |
| `owner` | Non-empty owner/team label. |
| `role` | Exact canonical `group/role` ID already present in RoleRegistry. Short role aliases are rejected. |
| `enabled` | Whether the Agent metadata is enabled. Defaults to `true`. |
| `description` | Human-readable description. |
| `compatibility.platforms` | Optional runtime platforms: `linux`, `darwin`, `win32`. An empty list means no platform restriction. |
| `compatibility.architectures` | Optional architecture slugs such as `x64` or `arm64`. An empty list means no architecture restriction. |

The registry synthesizes `builtin:<group>/<role>` identities for built-in roles and `role:<group>/<role>` aliases for user-defined roles. Those namespaces are reserved and cannot be claimed by custom Agent records.

`effective_enabled` is computed, not self-declared: it is true only when the Agent is enabled, its referenced Role and Role group are enabled, and the current runtime satisfies its compatibility constraints.

## Security boundary

Agent records use a strict schema. Unknown properties are rejected, including `tools`, `permission_tier`, `backend`, `capabilities`, `data_policy`, `sandbox_profile` and `write_access`. Adding or changing an Agent never expands the referenced Role's permissions. A role must exist under its canonical ID before registration succeeds.

Local registration writes a complete replacement file through a unique temporary file with mode `0600`, fsync and atomic rename. Symlinked/non-regular files, malformed YAML, invalid role references and files larger than 2 MiB fail closed. A failed reload clears the in-memory Agent view instead of retaining stale entries.

## Query and registration

- `GET /api/agents` lists all entries; `?enabled_only=true` filters to effective-enabled entries.
- `POST /api/agents` validates and registers a custom Agent metadata record.
- MCP `list_agents` returns the same metadata view and supports `enabled_only`.

These APIs manage logical identity metadata only. Task admission still validates and executes the referenced Role through the normal policy, permission, Worker and sandbox checks.

## Capability profiles (P11.2)

`GET /api/agents/:id/capabilities` and MCP `get_agent_capability_profile` return two separate views:

- `declared` is derived only from the canonical Role and its configured CapabilityBinding: task classes (Role group and canonical Role ID), built-in/MCP tool declarations, adapter/Worker binding, backend/model need, configured context/output token caps, turn/time limits, data policy, permission tier, sandbox/write access, skills and result schema.
- `verified` contains evidence-backed checks: built-in tool permission-matrix evaluation, current external Worker executable resolution, live MCP tool discovery, and (only when requested) backend health plus advertised model availability.

Use `?verify=true` on the Web endpoint or `verify: true` in the MCP tool to perform live MCP/Backend probes. A normal profile read performs no network probe. Disabled Agents are not actively probed. Backend probing first enforces the same `local_only` data-policy check as task dispatch. The response never exposes Worker command/args/environment, MCP credentials, backend URLs/API keys, prompts or skill content.

Configured `max_context_tokens` and `max_output_tokens` are declarations from the CapabilityBinding. The current Backend health interface does not report an actual context window; therefore `verified.context_limits.status` remains `declared_only` with `observed_context_tokens: null`. It must not be treated as proof that a model supports the configured context limit. Overall status reports `verified`, `partial`, `unavailable`, or `not_checked` rather than upgrading declared metadata to runtime capability.

## Agent routing (P11.3)

A task may pin an Agent with `agent_id`, or ask the router to select one with `agent_requirements`:

```json
{
  "agent_requirements": {
    "task_class": "general/tool_runner",
    "required_tools": ["repo_snapshot"],
    "verify": false,
    "allow_partial": false
  },
  "task": "Inspect the repository"
}
```

The top-level `role` may be omitted when an Agent is pinned or routing requirements are provided; the Dispatcher resolves the selected Agent to its canonical Role before ordinary request validation. Without Agent routing, `role` remains required. Supplying both `agent_id` and `agent_requirements`, or a conflicting `role`, is rejected before a task is created.

The planner returns a per-candidate explanation with `exact`, `partial`, `unavailable` or `incompatible` status, matched capabilities, missing requirements and safe reason codes. Exact matches always win. A partial candidate is selected only when `allow_partial: true`; live evidence collection is separately opt-in with `verify: true`. Required context tokens remain partial when only a configured cap exists and no measured context window is available.

Use `POST /api/agents/route` or MCP `plan_agent_route` to inspect a plan without dispatching. MCP `dispatch_task` supports `agent_id` or `agent_requirements`; its `role` may be omitted only when exactly one Agent selector is supplied. The same applies to Web/local dispatch. Supplying both selectors, a disabled/unknown Agent, no acceptable match, or a conflicting supplied Role is rejected before task creation.

The selected Agent ID and `exact` / `partial` / `pinned` status are recorded in the append-only `agent_route_selected` event and returned in TaskSummaryView. Automatically selected Agent/Role values are derived routing decisions and are excluded from the caller's idempotency request snapshot; explicit `agent_id` pins remain part of request identity. This means retries using the same key continue to return the original task even if candidate availability/order changes.

Hub-to-Worker dispatch strips Agent ID and requirement metadata from the Worker payload after resolving the canonical Role; only the canonical Role and task are sent for execution. The Hub retains selection metadata in its response/audit trail. The Worker independently applies its own permission, data-policy and Worker checks. Thus Agent metadata is a routing hint, never an execution grant.

## Agent release versioning and staged rollout (P11.6)

Custom Agents use a V2 catalog in `agents.yaml`:

```yaml
version: 2
agents:
  research_assistant:
    active_version: 1.0.0
    releases:
      1.0.0:
        id: research_assistant
        version: 1.0.0
        owner: research-team
        role: general/tool_runner
        enabled: true
        description: Stable release
        compatibility: { platforms: [linux], architectures: [x64] }
        deprecated: false
        deprecation_note: null
    rollout: null
```

Legacy V1 files remain readable and are not rewritten during ordinary reads. The first successful version mutation atomically writes the V2 catalog. Each release is immutable: a duplicate version cannot be overwritten; Agent ID and owner remain stable; every release must reference an existing canonical Role. Registering a release does not make it active. Built-in and user-role-derived Agent aliases remain immutable at `1.0.0`.

`active_version` controls the stable release for new tasks. A request can include `agent_version` with `agent_id` to pin an exact release; this bypasses staged rollout and the version is part of the caller's idempotency identity. Without an explicit version, the Dispatcher resolves the current rollout policy for new tasks:

- Percentage rollout uses a server-generated secret salt and a SHA-256 bucket derived from Agent ID, candidate version, salt and trusted correlation ID. The same correlation key remains in the same cohort.
- Allowlist rollout uses the trusted initiator identity resolved by the host. A caller cannot provide an initiator ID as a dispatch override.

Rollout salt and allowlist identities are never returned by list/version/operation/audit APIs. Percentage and allowlist reports expose only the strategy, candidate version, percentage or allowlist count.

Activation and rollback require a 3–512 character reason. Deprecation is allowed only for a non-active release and requires a note. Deprecated releases cannot be selected for new dispatch or used as rollout candidates. Emergency reactivation requires an explicit `allow_deprecated` flag and clears the deprecated marker as part of the same catalog write.

The append-only task `agent_route_selected` event stores the exact selected Agent version, the active version at dispatch time, and rollout metadata. TaskSummary reads the version from that event rather than the live registry, so an activation/rollback never changes an existing task's version snapshot. Automatically selected versions are derived routing metadata and are excluded from the idempotency request snapshot; an explicit version pin remains in it. Hub-to-Worker calls still strip Agent/version metadata and send only the canonical Role and task.

Version controls are available through Web endpoints under `/api/agents/:id/versions`, `/activate`, `/rollback`, `/rollout`, `/deprecate`, and `/version-events`; MCP tools are `list_agent_versions`, `register_agent_version`, `activate_agent_version`, `rollback_agent_version`, `set_agent_rollout_policy`, `deprecate_agent_version`, and `get_agent_registry_events`. Every mutation records an actor category, source/target version and reason in the local SQLite Agent registry audit journal.
