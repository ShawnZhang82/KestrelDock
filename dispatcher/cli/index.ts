#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  renderBenchmarkMarkdown,
  runPhase0Benchmark,
  type BenchmarkSuiteName,
} from '../core/benchmark.js';
import { CustomToolRegistry } from '../core/custom-tools.js';
import {
  DeploymentProfileStore,
  isSafeDeploymentInstallRoot,
  resolveDeploymentInstallRoot,
  type DeploymentProfileV1,
} from '../core/deployment-profile.js';
import {
  formatUnmanagedAgentNodeGuidance,
  promotePendingRelease,
} from '../core/release-pointer.js';
import { LifecycleManager } from '../core/lifecycle-manager.js';
import { LifecycleFleetManager } from '../core/lifecycle-fleet-manager.js';
import { RunAssetRegistry, type RunAssetKind } from '../core/run-asset-registry.js';
import { KestrelDockDispatcher } from '../core/dispatcher.js';
import { createRuntimeDispatcher } from '../runtime.js';
import {
  installClientIntegration,
  SUPPORTED_INSTALL_TARGETS,
  uninstallClientIntegration,
  type InstallTarget,
} from '../core/installer.js';
import { runMcpStdioServer } from '../core/mcp-server.js';
import { GatewayAuthStore, KestrelDockRemoteServer } from '../core/remote-server.js';
import { KESTRELDOCK_VERSION } from '../core/version.js';
import type {
  DataPolicy,
  ExternalWorkerInferenceMode,
  McpNetworkPolicy,
  McpTransportType,
  NodeTrustZone,
  RoleMcpToolBinding,
  TaskStatus,
  WorkerAdapterName,
  WorkerOutputMode,
  WorkerPromptMode,
} from '../core/types.js';
import { KestrelDockWebServer } from '../web/server.js';
import { formatDoctorReport, openBrowserUrl, runDoctorCheck, runInteractiveSetup } from './onboarding-commands.js';
import {
  formatKdkUpdateSummary,
  normalizeUpdateScopeOption,
  normalizeUpdateSourceOption,
  runKdkUpdateCommand,
} from './update-command.js';
import { loadOpsAutonomyConfig } from '../core/ops-autonomy-config.js';
import { loadOpsHubConfig } from '../core/ops-hub-config.js';
import { OPS_ACTION_KINDS } from '../core/ops-types.js';
import { redactSensitiveText } from '../core/secret-hygiene.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const STANDALONE_BOOL_FLAGS = new Set([
  'yes',
  'check',
  'dry-run',
  'force',
  'no-restart',
  'help',
  'all',
  'open',
  'json',
]);

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-f') {
      flags['follow'] = true;
    } else if (token === '-y') {
      flags['yes'] = true;
    } else if (token === '-h') {
      flags['help'] = true;
    } else if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 0) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (!STANDALONE_BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function printHelp(showAll = false): void {
  console.log(`KestrelDock CLI (kdk / kestreldock) — Cloud-Steered, Local-Docked Multi-Agent Control Plane

Usage:
  kdk <command> [options]          (alias: kestreldock)

Quick Start (Most Common Commands):
  setup                       60-second interactive wizard to connect your first cloud or local model
  web [--open] [--port <n>]   Launch Web Dashboard Control Plane at http://127.0.0.1:8787 (--open opens browser)
  doctor [--json]             Check runtime, model reachability, tools, ports & MCP clients with fix hints
  update [--source auto|hub|github] [--check]  Upgrade KestrelDock (auto-detects Hub vs GitHub; interactive or flag choice)
  install mcp [--dry-run]     One-command setup for local stdio MCP clients (antigravity/claude/gemini/cursor/kimi)
  status                      Inspect local profile, backend health, memory pressure, and task counts
  serve [--port <n>]          Start remote Streamable HTTP MCP gateway (/mcp & /mcp/ro + OAuth 2.1 + federation)`);

  if (!showAll) {
    console.log(`
More Commands (run \`kdk --help --all\` for the complete 30+ command reference):
  mcp                         Start stdio MCP server
  pair | token | client       Manage OAuth 2.1 pairing codes, master tokens & remote clients
  project | tasks | dispatch  Manage local projects and submit/monitor CLI tasks
  roles | role | skill | group  Inspect and customize domain roles & shared skills
  worker | mcp-server         Configure external CLI/ACP workers and global MCP server pool
  workflow | node | fleet | ops  Manage DAG workflows, multi-node federation & fleet operations
  retention | backup | hygiene   Storage lifecycle, backups & sandbox cleanup

Global options:
  --profile <name>            Override hardware/backend profile (default from system.base.yaml)
  --home <dir>                Override KestrelDock repository root
  --json                      Output machine-readable JSON
  --all                       Show complete CLI command reference
`);
    return;
  }

  console.log(`
All Commands:
  mcp                         Start the stdio MCP server (for Antigravity / Gemini CLI / Kimi CLI)
  serve                       Start native cross-network Streamable HTTP MCP gateway (/mcp & /mcp/ro + OAuth 2.1 + federation)
    --port <num>              Port to listen on (default: 8790)
    --host <addr>             Bind host (default: 127.0.0.1; behind Tailscale Serve/Funnel, Caddy, Nginx, or LAN)
    --node-id <id>            Stable compute node ID for multi-node federation (default: <hostname>-<device_fp>)
    --mode <full|edge>        Runtime mode: full (default Hub/standalone) or edge (lightweight worker node, lite profile)
    --public-url <origin>     Public HTTPS origin for OAuth 2.1 discovery (e.g. https://mac-m5.tailxxxx.ts.net)
    --allow-workspace <dirs>  Comma-separated allowed workspace root directories (defaults strictly to project root)
    --read-only               Force read-only mode across all endpoints (blocks isolated_worktree write roles)
    --token <secret>          Explicit Bearer token override (otherwise persisted in ~/.kestreldock/gateway.yaml)
  pair [--read-only]          Generate a 2-minute one-time pairing code (XXXX-XXXX) for OAuth 2.1 / remote node login
  token [show | rotate]       Show or atomically rotate the remote gateway master Bearer token
  client <subcommand>         Manage persistent OAuth Client ID & Secret credentials (e.g. for Gemini Web)
    client create [--name n]  Create a new OAuth Client ID & Secret (--read-only for read-only grant)
    client list               List configured OAuth clients
    client revoke <client_id> Revoke an OAuth client and invalidate its issued sessions
  tool <subcommand>           Manage cloud-guided custom local tools (~/.kestreldock/tools/)
    tool list                 List all registered custom local tools
    tool show <name>          Show custom tool metadata and source code
    tool remove <name>        Delete a registered custom local tool
  outputs [--limit <n>]       List recent task outputs and conversation logs saved in ~/.kestreldock/
  assets <subcommand>         Unified read-only Run data asset index
    assets list [--run-id id] [--kind kind] [--limit n] [--offset n]
    assets show <asset-id>    Show one indexed asset reference
    assets verify [--run-id id] [--kind kind] [--limit n] [--offset n]  Hash registered files
    assets duplicates [--run-id id] [--limit n]  Read-only SHA-256 duplicate audit
  retention <subcommand>      Inspect local logs, task outputs, and retention
    retention status           Show storage and quarantine status
    retention plan              Preview expired logs and mirrored outputs
    retention run --dry-run     Preview only (default)
    retention run --apply       Move eligible files into recovery quarantine
    retention purge             Preview expired quarantine payloads
    retention purge --apply      Permanently delete expired payloads after SHA-256 checks
    retention restore <job_id> Restore quarantined files without overwriting
    retention pin <run_id>      Protect a task and its local records
    retention unpin <run_id>    Remove the task protection pin
  storage status               Show local KestrelDock storage usage
    retention fleet status      Aggregate retention/storage status for local and registered remote nodes
    retention fleet plan        Aggregate read-only cleanup previews across registered remote nodes
    retention fleet policy get <node-id>
    retention fleet policy set <node-id> [--worker-log-days n] [--events-days n] [--conversation-days n] [--output-days n] [--quarantine-days n]
    retention fleet policy clear <node-id>
  project <subcommand>        Manage Projects vs. Daily Sessions (~/.kestreldock/projects/)
    project list              List registered projects (pass --all to include archived)
    project add <id>          Smart add: attach existing --path <dir>, or create new project dir
    project create <id>       Create a new project (--title "..." [--path <dir>] [--node <id>] [--git])
    project attach <id>       Register an existing directory as a project (--path <dir> [--title "..."] [--node <id>])
    project show <id>         Show project metadata, outputs/, and .kdk/PROJECT.md context
    project edit <id>         Update project title or description (--title "..." --description "...")
    project promote <run_id>  Promote a daily-session run into a project (--project <id> [--title "..."])
    project archive <id>      Archive a project (use \`project unarchive <id>\` to restore)
    project delete <id>       Unregister a project (alias: remove/rm; --delete-files deletes managed dir)
  node <subcommand>           Manage federated remote KestrelDock compute nodes (~/.kestreldock/nodes.yaml)
    node list                 List local node + all remote compute nodes with live pressure, slots, and latency
    node add <id> --url <u>   Register a remote KestrelDock compute node (--token, --trust-zone, --priority, --readonly, --dev, --no-auto-deploy, --workspace, --tags, --allow-private-http)
    node test <id>            Probe remote node health, auth, latency, capabilities, and enabled roles
    node enable <id>          Enable a federated compute node
    node disable <id>         Disable a federated compute node
    node restart <id>         Gracefully restart a remote compute node via POST /ops/restart ([--reason "..."] [--no-wait] [--wait-timeout <sec>])
    node remove <id>          Remove a federated compute node
  status                      Show profile, backend health, memory pressure, and task counts
  roles [--group <id>]        List registered roles grouped by domain (alias for \`role list\`)
  group <subcommand>          Manage role groups (list | enable | disable | create | delete)
    group list                List all built-in and user-defined role groups
    group enable <id>         Enable a role group (saved in ~/.kestreldock/roles/overrides.yaml)
    group disable <id>        Disable a role group
    group create <id>         Create a custom user group (--title "..." --description "...")
    group delete <id>         Delete a user-defined custom group
  role <subcommand>           Manage individual roles (list | create | enable | disable | delete | validate)
  skill <subcommand>          Manage shared role skills (list | show | validate)
    skill list                List built-in and user shared skills with version, source, tokens, and required tools
    skill show <domain/name>  Inspect skill metadata and stripped Markdown body
    skill validate            Validate all shared skills and role-level skill bindings (frontmatter, budgets, tools)
  workflow <subcommand>       Manage versioned P15 Workflows (list | validate | draft | publish | deprecate | rollback | run | inspect | approve)
  hygiene [--dry-run]         Clean stale sandbox temp dirs and orphaned worktrees (--max-age-minutes <n>)
  backup <subcommand>         Lightweight SHA-256-verified SQLite + YAML backup & restore (create | verify | restore)
  fleet <subcommand>          Hub star-topology fleet status, health verify, and sync plan (status | verify | sync)
  update [options]            Upgrade KestrelDock (alias: upgrade) — auto-detects node identity (Hub/member/standalone)
    --source <auto|hub|github>  Upgrade source: auto (recommended by node role), hub (via ops-hub.yaml), or github (direct)
    --check | --dry-run       Check latest version & preview upgrade plan without modifying files
    --version <vX.Y.Z>        Pin target release tag (alias: --tag)
    --scope <self|hub|nodes|all>  Hub-node rollout scope (default: self; hub/nodes/all orchestrates fleet upgrade)
    --nodes <id1,id2>         Restrict fleet/Hub upgrade target node IDs
    --hub-url <url>           Explicit Hub origin when updating via Hub (pair with --hub-token)
    --repo <owner/repo>       Override GitHub repository slug (default: ShawnZhang82/KestrelDock)
    --force                   Force reinstall even if already at target version
    --no-restart              Stage/install update without restarting background services
    --yes | -y                Skip interactive source selection and confirmation prompts
  ops <subcommand>            Fleet operations view via OpsHub (status | autonomy | ledger)
    ops status [--json] [--refresh]   Show Hub-authoritative fleet nodes (or local-direct snapshot)
    ops autonomy [--json]             Show effective ops autonomy policy and circuit breakers
    ops ledger [--limit <n>] [--json] Show recent ops autonomy ledger entries (default 20, max 100)
    role list [--group <id>]  List roles with group, adapter, model, and source
    role create <group/name>  Scaffold a custom role in ~/.kestreldock/roles/<group>/<name>/
      --adapter <name>        pi_worker | cli_worker | generic_agent | tool_worker
      --worker <id>           External CLI worker ID from \`kdk worker list\` (auto-sets adapter=cli_worker)
      --capability <name>     general_research (default) | coding_fast | coding_deep | vision_inspect
      --data-policy <policy>  local_only (default) | cloud_allowed
      --mcp <srv:t1,t2;...>   Bind global MCP server tool allowlists to this role
      --skills <id1,id2>      Bind shared skill IDs (e.g. office/word-docs,coding/code-review)
      --description <text>    Short role description
    role enable <id>          Enable a role (accepts group/name or short name)
    role disable <id>         Disable a role
    role delete <group/name>  Delete a user role or revert a user override on a built-in role
    role validate             Validate all built-in and user role groups, SOULs, MCP bindings, workers, and schemas
  worker <subcommand>         Manage external CLI agent workers (~/.kestreldock/workers.yaml)
    worker list               List built-in pi + user-registered CLI workers (Claude Code, Codex, Kimi, Hermes, etc.)
    worker presets            Show built-in CLI worker presets (claude_code, codex, kimi_code, hermes, gemini_cli)
    worker add <id>           Register a CLI agent worker (supports --preset <name> or custom flags)
      --preset <name>         Start from a preset (claude_code | codex | kimi_code | hermes | gemini_cli)
      --command <bin>         Executable name or path (e.g. claude, codex, kimi, hermes)
      --args <a,b>            Comma-separated CLI args (supports {prompt}, {system_prompt}, {workdir}, {output_file})
      --protocol <mode>       cli (default) | acp (persistent ACP stdio JSON-RPC execution)
      --prompt-mode <mode>    arg (default) | stdin
      --output-mode <mode>    text (default) | claude_json | codex_jsonl
      --proxy                 Opt-in: route compatible CLI through node loopbackProxy (OPENAI_BASE_URL/ANTHROPIC_BASE_URL)
      --network <policy>      allow_egress (default) | local_only
      --fallback-on-error     Opt-in: auto-fallback to built-in generic_agent on runtime error (idempotent roles only)
      --timeout <seconds>     Timeout ceiling in seconds (default: 300)
    worker test <id> [--live] Probe PATH, env, L2 auth/ACP handshake (add --live for single-turn smoke test)
    worker enable <id>        Enable an external CLI worker
    worker disable <id>       Disable an external CLI worker
    worker remove <id>        Remove an external CLI worker from ~/.kestreldock/workers.yaml
    worker bind <worker_ref>  Bind/unbind a worker across roles or role groups (~/.kestreldock/roles/)
      --group <id[,id...]>    Target role group(s) (updates group.yaml default_allowed_workers)
      --role <g/n[,g/n...]>   Target role(s) (updates role.yaml allowed_workers)
      --default               Also set this worker as the target default_worker
      --unbind                Remove this worker from the target allowlist(s)
  mcp-server <subcommand>     Manage global MCP server pool (~/.kestreldock/mcp_servers.yaml)
    mcp-server list           List configured MCP servers, transport, policy, and discovered tools
    mcp-server presets        Show built-in MCP server presets (google_workspace, office_word/excel/ppt, blender, etc.)
    mcp-server add <id>       Configure an MCP server once (supports --preset <name> or custom flags)
      --preset <name>         Start from a built-in preset (context7 | blender | remotion | google_flow | google_workspace | google_drive | office_word | office_excel | office_ppt | filesystem | fetch)
      --transport <type>      stdio (default) | streamable_http
      --command <bin>         Command for stdio transport (e.g. uvx, npx)
      --args <a,b>            Comma-separated args for stdio transport
      --url <https://...>     Endpoint URL for streamable_http transport
      --network <policy>      local_only (default) | allow_egress
      --concurrency <n>       Max concurrent tool calls to this server (e.g. 1 for Blender)
      --timeout <seconds>     Per-tool call timeout in seconds (default: 180)
      --idle-ttl <seconds>    Idle connection recycle TTL in seconds (default: 600)
    mcp-server test <id>      Connect, discover tools, and cache tool schemas for role allowlists
    mcp-server enable <id>    Enable a configured MCP server
    mcp-server disable <id>   Disable a configured MCP server
    mcp-server remove <id>    Remove an MCP server from ~/.kestreldock/mcp_servers.yaml
  dispatch                    Submit a task directly from CLI (useful for testing and ops)
    --role <name>             Role name (scout | reviewer | tool_runner | office/doc_assistant | ...)
    --task <text>             Task description
    --node <id|auto|local>    Target compute node ("local", "auto" load-aware federation, or a node ID)
    --workspace <dir>         Target workspace directory (default: current project for local runs)
    --tool <name>             Tool name for tool_runner (git_diff_bundle | rg_search | repo_snapshot)
    --pattern <regex>         Search pattern for rg_search
    --paths <a,b>             Comma-separated focus paths
    --wait <seconds>          Wait up to N seconds (default: 25; CLI loops until terminal if --sync)
    --sync                    Wait until task finishes completely
  tasks                       List recent tasks from SQLite WAL
    --status <status>         Filter by task status
    --role <name>             Filter by role
    --limit <n>               Max rows (default: 20)
  logs <run_id> [-f] [--raw]  Inspect events.jsonl (or worker.log with --raw); -f follows live
  cancel <run_id>             Cancel a queued/running task and kill its process group
  diff <run_id>               Preview Writer patch.diff, changed files, and approval status
  review-patch <run_id>       Launch read-only Reviewer cross-check against a Writer worktree
  approve <run_id> [--note]   Apply Writer patch.diff to main workspace and remove worktree
  reject <run_id> [--note]    Reject Writer patch and discard isolated worktree
  benchmark                   Run Phase 0 calibration & baseline suite (smoke/concurrency/thinking/e2e)
    --suite <list>            Comma-separated suites or "all" (default: smoke,concurrency,thinking)
    --concurrency <1,2,4>     Concurrency levels to sweep (default: 1,2,4)
    --samples <path>          Custom samples JSON path (default: tests/benchmarks/samples.json)
    --workspace <dir>         Workspace path for E2E samples (default: repo root)
    --e2e-limit <n>           Limit number of E2E samples executed
    --out <dir>               Output directory for report.json and report.md
  web                         Start lightweight local Web observability dashboard
    --port <n>                HTTP port (default: 8787)
    --host <addr>             Bind host (default: 127.0.0.1, loopback-only by default)
  install <target>            One-command setup for MCP clients (antigravity|gemini|claude|cursor|kimi|kimi-code|mcp)
    --dry-run                 Preview target files without writing to disk
  uninstall <target>          Safely remove KestrelDock entry for a target client
  antigravity-config          Print ready-to-paste MCP server JSON configuration

Global options:
  --profile <name>            Override hardware/backend profile (default from system.base.yaml)
  --home <dir>                Override KestrelDock repository root
  --json                      Output machine-readable JSON
`);
}

async function cmdStatus(dispatcher: KestrelDockDispatcher, asJson: boolean): Promise<void> {
  await dispatcher.init({ recoverOrphaned: false });
  const status = await dispatcher.getStatus();
  if (asJson) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log(`KestrelDock Status`);
  console.log(`  Profile:   ${status.profile} (detected=${status.device.detected_profile})`);
  console.log(
    `  Device:    ${status.device.hostname} (${status.device.platform}/${status.device.arch}, ${status.device.cpu_cores}c/${status.device.memory_total_gb}GB, ${status.device.gpu_hint}, fp=${status.device.device_fingerprint})`,
  );
  console.log(
    `  Data Dir:  ${dispatcher.config.paths.userDataDir} (outputs/ · conversations/ · runs/)`,
  );
  console.log(
    `  Platform:  os=${status.platform.os} sandbox=${status.platform.sandbox_provider} workspace=${status.platform.workspace_provider}`,
  );
  console.log(
    `  Pressure:  ${status.scheduler.pressureLevel} (${status.scheduler.lastResourceSnapshot?.detail ?? 'n/a'})`,
  );
  console.log(
    `  Workers:   model=${status.scheduler.activeModel}/${status.scheduler.effectiveModelLimit} tool=${status.scheduler.activeTool}/${status.scheduler.activeToolLimit} queued=${status.scheduler.queuedTotal}/${status.scheduler.maxQueueSize}`,
  );
  const piRt = status.workerRuntimes.pi;
  console.log(
    `  WorkerCLI: ${piRt.binary} -> ${piRt.available ? `OK (${piRt.resolvedPath})` : `NOT FOUND (auto-fallback to built-in generic_agent ${piRt.fallbackEnabled ? 'ON' : 'OFF'})`}`,
  );
  if (status.workerRuntimes.external.length > 0) {
    console.log(`  ExtWorkers: ${status.workerRuntimes.external.length} configured`);
    for (const w of status.workerRuntimes.external) {
      const avail = w.available ? `OK (${w.resolved_path})` : 'NOT FOUND (fallback)';
      console.log(
        `    - ${w.id.padEnd(15)} [${w.enabled ? 'ON ' : 'OFF'}] ${w.command.padEnd(10)} ${w.network_policy.padEnd(12)} -> ${avail}`,
      );
    }
  }
  console.log(`  Backends:`);
  for (const b of status.backends) {
    const state = b.ok ? `OK (${b.latencyMs}ms)` : `DOWN (${b.error ?? 'error'})`;
    console.log(`    - ${b.backend} [${b.driver}] ${b.baseUrl} -> ${state}`);
    if (b.models.length > 0) {
      console.log(`      models: ${b.models.join(', ')}`);
    }
  }
  console.log(`  Tasks:     ${JSON.stringify(status.taskCounts)}`);
  console.log(`  MCP Pool:  ${status.mcpServers.length} configured server(s)`);
  for (const s of status.mcpServers) {
    console.log(
      `    - ${s.id.padEnd(15)} [${s.enabled ? 'ON ' : 'OFF'}] ${s.transport.padEnd(15)} ${s.network_policy.padEnd(12)} conc=${s.max_concurrency} tools=${s.discovered_tool_count}`,
    );
  }
  console.log(`  Groups:`);
  for (const g of status.groups) {
    console.log(
      `    - ${g.id.padEnd(15)} [${g.enabled ? 'ON ' : 'OFF'}] (${g.roleCount} roles, ${g.source}) ${g.title}`,
    );
  }
  console.log(`  Roles:`);
  for (const r of status.roles) {
    console.log(
      `    - ${r.id.padEnd(26)} ${r.enabled ? 'enabled ' : 'disabled'} adapter=${r.adapter} capability=${r.capability ?? 'none'}`,
    );
  }
}

function cmdRoles(
  dispatcher: KestrelDockDispatcher,
  flags: Record<string, string | boolean>,
  asJson: boolean,
): void {
  const groupFilter = strFlag(flags, 'group');
  const roles = dispatcher.registry.listAll({ group: groupFilter }).map((r) => {
    const cap = r.capability ? dispatcher.config.capabilityBindings[r.capability] : undefined;
    return {
      id: r.id,
      group: r.group,
      name: r.name,
      description: r.description,
      source: r.source,
      enabled: r.enabled && r.groupEnabled,
      role_enabled: r.enabled,
      group_enabled: r.groupEnabled,
      adapter: r.adapter,
      capability: r.capability,
      resolved_model: cap?.model_id ?? null,
      reasoning_mode: cap?.reasoning_mode ?? null,
      data_policy: r.data_policy,
      sandbox_profile: r.sandbox_profile,
      write_access: r.write_access,
      tools: r.tools,
      mcp_tools: r.mcp_tools,
      timeout_seconds: r.timeout_seconds,
      max_turns: r.max_turns,
      config_hash: r.configHash.slice(0, 12),
    };
  });

  if (asJson) {
    console.log(JSON.stringify(roles, null, 2));
    return;
  }

  let lastGroup = '';
  for (const r of roles) {
    if (r.group !== lastGroup) {
      const grp = dispatcher.registry.getGroup(r.group);
      console.log(
        `\n[${r.group}] ${grp?.title ?? r.group} (${grp?.enabled ? 'ON' : 'OFF'}, ${grp?.source ?? 'builtin'})`,
      );
      lastGroup = r.group;
    }
    console.log(
      `  ${r.id.padEnd(28)} [${r.enabled ? 'ON ' : 'OFF'}] (${r.source.padEnd(13)}) adapter=${r.adapter} cap=${r.capability ?? '-'} model=${r.resolved_model ?? '-'}`,
    );
  }
}

async function cmdGroup(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      const groups = dispatcher.registry.listGroups().map((g) => ({
        ...g,
        roles: dispatcher.registry.listAll({ group: g.id }).map((r) => r.name),
      }));
      if (asJson) {
        console.log(JSON.stringify(groups, null, 2));
      } else {
        for (const g of groups) {
          console.log(
            `${g.id.padEnd(16)} [${g.enabled ? 'ON ' : 'OFF'}] (${g.source.padEnd(13)}) ${g.title} — roles: [${g.roles.join(', ')}]`,
          );
        }
      }
      break;
    }
    case 'enable':
    case 'disable': {
      const groupId = positionals[1];
      if (!groupId) throw new Error(`group ${sub} requires <group_id>`);
      const updated = await dispatcher.roleManager.setGroupEnabled(groupId, sub === 'enable');
      dispatcher.reloadRegistry();
      console.log(JSON.stringify(updated, null, 2));
      break;
    }
    case 'create': {
      const groupId = positionals[1];
      if (!groupId) throw new Error('group create requires <group_id>');
      const created = await dispatcher.roleManager.createGroup({
        id: groupId,
        title: strFlag(flags, 'title') ?? groupId,
        description: strFlag(flags, 'description') ?? `Custom role group '${groupId}'`,
      });
      dispatcher.reloadRegistry();
      console.log(JSON.stringify(created, null, 2));
      break;
    }
    case 'delete': {
      const groupId = positionals[1];
      if (!groupId) throw new Error('group delete requires <group_id>');
      const res = await dispatcher.roleManager.deleteGroup(groupId);
      dispatcher.reloadRegistry();
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown group subcommand: ${sub}`);
  }
}

async function cmdRole(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list':
      cmdRoles(dispatcher, flags, asJson);
      break;
    case 'validate': {
      const res = dispatcher.roleManager.validateAll(
        dispatcher.mcpPool,
        dispatcher.workerRegistry,
      );
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'enable':
    case 'disable': {
      const target = positionals[1];
      if (!target) throw new Error(`role ${sub} requires <group/name | name>`);
      const updated = await dispatcher.roleManager.setRoleEnabled(target, sub === 'enable');
      dispatcher.reloadRegistry();
      console.log(JSON.stringify({ id: updated.id, enabled: updated.enabled, groupEnabled: updated.groupEnabled }, null, 2));
      break;
    }
    case 'create': {
      const target = positionals[1];
      if (!target || !target.includes('/')) {
        throw new Error('role create requires <group>/<name>, e.g. video/script_writer');
      }
      const [group, name] = target.split('/') as [string, string];
      const existingGroup = dispatcher.registry.getGroup(group);
      const mcpRaw = strFlag(flags, 'mcp');
      const skillsRaw = strFlag(flags, 'skills');
      const skills = skillsRaw !== undefined
        ? skillsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const workerId = strFlag(flags, 'worker');
      const defaultAdapter: WorkerAdapterName = workerId
        ? 'cli_worker'
        : mcpRaw
          ? 'generic_agent'
          : (existingGroup?.default_adapter ?? 'pi_worker');
      const adapter = (strFlag(flags, 'adapter') ?? defaultAdapter) as WorkerAdapterName;
      const capability =
        adapter === 'tool_worker'
          ? null
          : strFlag(flags, 'capability') ?? existingGroup?.default_capability ?? 'general_research';
      const description =
        strFlag(flags, 'description') ?? `Custom local sub-agent '${group}/${name}'`;
      const dataPolicy = (strFlag(flags, 'data-policy') ?? 'local_only') as DataPolicy;
      const mcpTools: RoleMcpToolBinding[] = [];
      if (mcpRaw) {
        for (const segment of mcpRaw.split(';').map((s) => s.trim()).filter(Boolean)) {
          const [serverId, allowPart] = segment.split(':');
          if (!serverId || !allowPart) {
            throw new Error(
              `Invalid --mcp segment '${segment}'. Expected format: server:tool1,tool2`,
            );
          }
          const allow = allowPart
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
          if (allow.length === 0) {
            throw new Error(`Invalid --mcp segment '${segment}': allowlist cannot be empty`);
          }
          mcpTools.push({ server: serverId.trim(), allow });
        }
      }
      const soulContent = `# Role: ${name} (${group})\n\nYou are **${name}**, a focused local sub-agent in the \`${group}\` group.\n\n## Responsibilities\n- ${description}\n- Stay grounded in the provided task and workspace inputs.\n\n## Output Expectations\nProvide a clear Markdown report with Summary, Key Sections, and Notes.\n`;

      const created = await dispatcher.roleManager.saveRole({
        group,
        name,
        description,
        adapter,
        worker_id: workerId,
        capability,
        data_policy: dataPolicy,
        mcp_tools: mcpTools,
        ...(skills !== undefined ? { skills } : {}),
        soulContent,
      });
      dispatcher.reloadRegistry();
      console.log(
        JSON.stringify(
          {
            id: created.id,
            group: created.group,
            name: created.name,
            source: created.source,
            user_dir: path.join(dispatcher.roleManager.userRolesDir, group, name),
          },
          null,
          2,
        ),
      );
      break;
    }
    case 'delete': {
      const target = positionals[1];
      if (!target || !target.includes('/')) {
        throw new Error('role delete requires <group>/<name>');
      }
      const [group, name] = target.split('/') as [string, string];
      const res = await dispatcher.roleManager.deleteOrRevertRole(group, name);
      dispatcher.reloadRegistry();
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown role subcommand: ${sub}`);
  }
}

async function cmdSkill(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      const skills = dispatcher.roleManager.listSkills().map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        version: entry.version,
        ref: entry.ref,
        source: entry.source,
        estimated_tokens: entry.estimated_tokens,
        required_tools: entry.required_tools,
        optional_mcp_servers: entry.optional_mcp_servers,
        tags: entry.tags,
        sha256: entry.sha256,
      }));
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              builtin_skills_dir: dispatcher.roleManager.builtinSharedSkillsDir,
              user_skills_dir: dispatcher.roleManager.userSkillsDir,
              skills,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (skills.length === 0) {
        console.log('No shared skills found.');
        return;
      }
      for (const s of skills) {
        const req = s.required_tools.length > 0 ? s.required_tools.join(',') : '-';
        console.log(
          `${s.ref.padEnd(36)} [${s.source}]  ~${String(s.estimated_tokens).padStart(4)} tok  tools=${req}  ${s.sha256.slice(0, 12)}`,
        );
      }
      break;
    }
    case 'show': {
      const skillId = positionals[1]?.trim();
      if (!skillId) throw new Error('skill show requires <domain/name>');
      const entry = dispatcher.roleManager.listSkills().find((s) => s.id === skillId);
      if (!entry) {
        throw new Error(`Unknown shared skill '${skillId}'. Run \`kdk skill list\` to inspect available skills.`);
      }
      const { parseSkillMarkdown } = await import('../core/skills.js');
      const parsed = parseSkillMarkdown(fs.readFileSync(entry.path, 'utf8'), {
        requireFrontmatter: entry.source === 'builtin_shared',
        expectedId: entry.id,
        sourceLabel: entry.id,
      });
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              id: entry.id,
              name: entry.name,
              description: entry.description,
              version: entry.version,
              ref: entry.ref,
              source: entry.source,
              sha256: entry.sha256,
              estimated_tokens: entry.estimated_tokens,
              required_tools: entry.required_tools,
              optional_mcp_servers: entry.optional_mcp_servers,
              tags: entry.tags,
              content: parsed.body,
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`# ${entry.name} (${entry.ref})`);
      console.log(`Source: ${entry.source} | ~${entry.estimated_tokens} tokens | sha256:${entry.sha256.slice(0, 12)}`);
      console.log(`Description: ${entry.description}`);
      if (entry.required_tools.length > 0) {
        console.log(`Required tools: ${entry.required_tools.join(', ')}`);
      }
      if (entry.optional_mcp_servers.length > 0) {
        console.log(`Optional MCP servers: ${entry.optional_mcp_servers.join(', ')}`);
      }
      console.log(`\n${parsed.body}`);
      break;
    }
    case 'validate': {
      const reg = dispatcher.roleManager.loadRegistry();
      const skills = reg.listSkills();
      const roleBindings = reg.listAll().map((r) => ({
        role: r.id,
        skills: r.skills,
        skill_refs: r.skillContents.map((s) => s.ref ?? s.id ?? s.path),
        estimated_tokens: r.skillContents.reduce((sum, s) => sum + (s.estimated_tokens ?? 0), 0),
      }));
      console.log(
        JSON.stringify(
          {
            ok: true,
            skills_count: skills.length,
            bound_roles_count: roleBindings.filter((r) => r.skills.length > 0).length,
            skills: skills.map((s) => ({
              id: s.id,
              ref: s.ref,
              source: s.source,
              estimated_tokens: s.estimated_tokens,
              sha256: s.sha256,
            })),
            roles: roleBindings.filter((r) => r.skills.length > 0),
          },
          null,
          2,
        ),
      );
      break;
    }
    default:
      throw new Error(`Unknown skill subcommand: ${sub}`);
  }
}

async function cmdMcpServer(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      const servers = dispatcher.mcpPool.listServers();
      if (asJson) {
        console.log(JSON.stringify(servers, null, 2));
        return;
      }
      if (servers.length === 0) {
        console.log(
          `No MCP servers configured yet (${dispatcher.mcpPool.configPath}).\nRun \`kdk mcp-server presets\` or \`kdk mcp-server add blender --preset blender\` to add one.`,
        );
        return;
      }
      for (const s of servers) {
        const endpoint =
          s.transport === 'stdio'
            ? `${s.command} ${(s.args ?? []).join(' ')}`.trim()
            : (s.url ?? '');
        console.log(
          `${s.id.padEnd(16)} [${s.enabled ? 'ON ' : 'OFF'}] ${s.transport.padEnd(15)} ${s.network_policy.padEnd(12)} conc=${s.max_concurrency} timeout=${s.tool_timeout_seconds}s tools=${s.discovered_tool_count}  ${endpoint}`,
        );
      }
      break;
    }
    case 'presets': {
      const presets = dispatcher.mcpPool.listPresets();
      if (asJson) {
        console.log(JSON.stringify(presets, null, 2));
        return;
      }
      for (const p of presets) {
        console.log(
          `${p.id.padEnd(18)} [${p.category.padEnd(7)}] ${p.config.transport.padEnd(15)} ${p.config.network_policy.padEnd(12)} — ${p.description}`,
        );
      }
      break;
    }
    case 'add': {
      const id = positionals[1] ?? strFlag(flags, 'preset');
      if (!id) {
        throw new Error(
          'mcp-server add requires <id> (or --preset <google_workspace|google_drive|office_word|office_excel|office_ppt|context7|blender|remotion|google_flow|filesystem|fetch>)',
        );
      }
      const presetName = strFlag(flags, 'preset');
      const preset = presetName
        ? dispatcher.mcpPool.listPresets().find((p) => p.id === presetName)
        : undefined;
      if (presetName && !preset) {
        throw new Error(
          `Unknown preset '${presetName}'. Available presets: ${dispatcher.mcpPool.listPresets().map((p) => p.id).join(', ')}`,
        );
      }

      const transport = (strFlag(flags, 'transport') ??
        preset?.config.transport ??
        'stdio') as McpTransportType;
      const command = strFlag(flags, 'command') ?? preset?.config.command;
      const argsRaw = strFlag(flags, 'args');
      const args = argsRaw
        ? argsRaw
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean)
        : (preset?.config.args ?? []);
      const url = strFlag(flags, 'url') ?? preset?.config.url;
      const networkPolicy = (strFlag(flags, 'network') ??
        preset?.config.network_policy ??
        'local_only') as McpNetworkPolicy;
      const maxConcurrency = strFlag(flags, 'concurrency')
        ? Number.parseInt(strFlag(flags, 'concurrency')!, 10)
        : (preset?.config.max_concurrency ?? 2);
      const toolTimeoutSeconds = strFlag(flags, 'timeout')
        ? Number.parseInt(strFlag(flags, 'timeout')!, 10)
        : (preset?.config.tool_timeout_seconds ?? 180);
      const idleTtlSeconds = strFlag(flags, 'idle-ttl')
        ? Number.parseInt(strFlag(flags, 'idle-ttl')!, 10)
        : (preset?.config.idle_ttl_seconds ?? 600);

      const saved = await dispatcher.mcpPool.saveServer({
        id,
        transport,
        description: strFlag(flags, 'description') ?? preset?.config.description ?? '',
        command,
        args,
        cwd: strFlag(flags, 'cwd') ?? preset?.config.cwd,
        env: preset?.config.env,
        url,
        headers: preset?.config.headers,
        network_policy: networkPolicy,
        max_concurrency: maxConcurrency,
        tool_timeout_seconds: toolTimeoutSeconds,
        idle_ttl_seconds: idleTtlSeconds,
      });
      console.log(JSON.stringify(saved, null, 2));
      break;
    }
    case 'test': {
      const id = positionals[1];
      if (!id) throw new Error('mcp-server test requires <id>');
      const res = await dispatcher.mcpPool.testAndDiscover(id);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(
          `MCP server '${res.serverId}' OK (${res.latencyMs}ms) — discovered ${res.tools.length} tool(s):`,
        );
        for (const t of res.tools) {
          console.log(`  - ${t.name}${t.description ? `: ${t.description.slice(0, 90)}` : ''}`);
        }
      } else {
        console.error(`MCP server '${res.serverId}' FAILED (${res.latencyMs}ms): ${res.error}`);
      }
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'enable':
    case 'disable': {
      const id = positionals[1];
      if (!id) throw new Error(`mcp-server ${sub} requires <id>`);
      const updated = await dispatcher.mcpPool.setServerEnabled(id, sub === 'enable');
      console.log(JSON.stringify({ id: updated.id, enabled: updated.enabled }, null, 2));
      break;
    }
    case 'remove':
    case 'delete': {
      const id = positionals[1];
      if (!id) throw new Error(`mcp-server ${sub} requires <id>`);
      const out = await dispatcher.mcpPool.deleteServer(id);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown mcp-server subcommand: ${sub}`);
  }
}

async function cmdWorker(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      await dispatcher.workerRegistry.refreshWorkerAuth();
      const workers = dispatcher.workerRegistry.listWorkers();
      if (asJson) {
        console.log(JSON.stringify(workers, null, 2));
        return;
      }
      if (workers.length === 0) {
        console.log(
          `No custom CLI workers configured yet (${dispatcher.workerRegistry.configPath}).\nBuilt-in 'pi' worker is always available (with auto-fallback).\nRun \`kdk worker presets\` or \`kdk worker add claude_code --preset claude_code\` to add Claude Code, Codex, Kimi Code, Hermes, etc.`,
        );
        return;
      }
      for (const w of workers) {
        const stateBadge = w.state.toUpperCase().padEnd(14);
        const protoBadge = w.protocol === 'acp' ? '[ACP]' : '[CLI]';
        const detail =
          w.state === 'ready'
            ? `${w.resolved_path}`
            : [
                w.auth_hint ?? w.state,
                w.circuit_expires_at ? `cooldown until ${w.circuit_expires_at}` : null,
              ]
                .filter(Boolean)
                .join(' | ');
        console.log(
          `${w.id.padEnd(15)} [${w.enabled ? 'ON ' : 'OFF'}] ${protoBadge} ${stateBadge} ${w.command.padEnd(10)} ${w.network_policy.padEnd(12)} -> ${detail}`,
        );
      }
      break;
    }
    case 'presets': {
      const presets = dispatcher.workerRegistry.listPresets();
      if (asJson) {
        console.log(JSON.stringify(presets, null, 2));
        return;
      }
      for (const p of presets) {
        console.log(
          `${p.id.padEnd(14)} ${p.config.command.padEnd(10)} ${p.config.network_policy.padEnd(12)} — ${p.description}`,
        );
      }
      break;
    }
    case 'add': {
      const id = positionals[1] ?? strFlag(flags, 'preset');
      if (!id) {
        throw new Error(
          'worker add requires <id> (or --preset <claude_code|codex|kimi_code|hermes|gemini_cli>)',
        );
      }
      const presetName = strFlag(flags, 'preset');
      const preset = presetName
        ? dispatcher.workerRegistry.listPresets().find((p) => p.id === presetName)
        : undefined;
      if (presetName && !preset) {
        throw new Error(
          `Unknown worker preset '${presetName}'. Available: ${dispatcher.workerRegistry.listPresets().map((p) => p.id).join(', ')}`,
        );
      }
      const command = strFlag(flags, 'command') ?? preset?.config.command;
      if (!command) {
        throw new Error('worker add requires --command <bin> or --preset <name>');
      }
      const argsRaw = strFlag(flags, 'args');
      const args = argsRaw
        ? argsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : (preset?.config.args ?? ['{prompt}']);
      const inferenceMode = (strFlag(flags, 'inference-mode') ?? preset?.config.inference_mode) as ExternalWorkerInferenceMode | undefined;
      const backend = strFlag(flags, 'backend');
      const modelId = strFlag(flags, 'model-id');
      const clearInferenceBinding = inferenceMode !== undefined && inferenceMode !== 'local_backend';
      const saved = await dispatcher.saveWorker({
        id,
        title: strFlag(flags, 'title') ?? preset?.config.title ?? id,
        description: strFlag(flags, 'description') ?? preset?.config.description ?? '',
        command,
        args,
        protocol: (strFlag(flags, 'protocol') ?? preset?.config.protocol ?? 'cli') as 'cli' | 'acp',
        prompt_mode: (strFlag(flags, 'prompt-mode') ??
          preset?.config.prompt_mode ??
          'arg') as WorkerPromptMode,
        output_mode: (strFlag(flags, 'output-mode') ??
          preset?.config.output_mode ??
          'text') as WorkerOutputMode,
        env: preset?.config.env,
        ...(preset?.config.auth_check ? { auth_check: preset.config.auth_check } : {}),
        inference_mode: inferenceMode,
        backend: clearInferenceBinding ? null : backend,
        model_id: clearInferenceBinding ? null : modelId,
        use_node_backend_proxy:
          flags['proxy'] !== undefined
            ? boolFlag(flags, 'proxy')
            : (preset?.config.use_node_backend_proxy ?? false),
        network_policy: (strFlag(flags, 'network') ??
          preset?.config.network_policy ??
          'allow_egress') as McpNetworkPolicy,
        use_os_sandbox: preset?.config.use_os_sandbox ?? false,
        fallback_to_builtin: preset?.config.fallback_to_builtin ?? true,
        fallback_on_error:
          flags['fallback-on-error'] !== undefined
            ? boolFlag(flags, 'fallback-on-error')
            : (preset?.config.fallback_on_error ?? false),
        timeout_seconds: strFlag(flags, 'timeout')
          ? Number.parseInt(strFlag(flags, 'timeout')!, 10)
          : (preset?.config.timeout_seconds ?? 300),
      });
      console.log(JSON.stringify(saved, null, 2));
      break;
    }
    case 'test': {
      const id = positionals[1];
      if (!id) throw new Error('worker test requires <id>');
      const live = boolFlag(flags, 'live');
      const res = live
        ? await dispatcher.workerRegistry.liveSmokeTestWorker(id)
        : await dispatcher.workerRegistry.testWorker(id);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        const parts = [
          `Worker '${res.workerId}' [${(res.state ?? 'ready').toUpperCase()}] -> ${res.resolvedPath}`,
          res.versionOutput ? `(${res.versionOutput})` : null,
          res.acp?.defaultModel ? `model=${res.acp.defaultModel}` : null,
          res.liveOk ? `live=OK (${res.liveLatencyMs}ms): ${res.liveOutputPreview}` : null,
        ].filter(Boolean);
        console.log(parts.join(' '));
      } else {
        const stateLabel = res.state ? ` [${res.state.toUpperCase()}]` : '';
        console.error(`Worker '${res.workerId}'${stateLabel} NOT READY: ${res.error ?? res.authHint ?? 'unknown error'}`);
      }
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'enable':
    case 'disable': {
      const id = positionals[1];
      if (!id) throw new Error(`worker ${sub} requires <id>`);
      const updated = await dispatcher.workerRegistry.setWorkerEnabled(id, sub === 'enable');
      console.log(JSON.stringify({ id: updated.id, enabled: updated.enabled }, null, 2));
      break;
    }
    case 'remove':
    case 'delete': {
      const id = positionals[1];
      if (!id) throw new Error(`worker ${sub} requires <id>`);
      const out = await dispatcher.workerRegistry.deleteWorker(id);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    case 'bind': {
      const workerRef = positionals[1];
      if (!workerRef) {
        throw new Error('worker bind requires <worker_id> --role <id> | --group <id> [--default] [--unbind]');
      }
      const rolesRaw = strFlag(flags, 'role') ?? strFlag(flags, 'roles');
      const groupsRaw = strFlag(flags, 'group') ?? strFlag(flags, 'groups');
      const roles = rolesRaw ? rolesRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const groups = groupsRaw ? groupsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (roles.length === 0 && groups.length === 0) {
        throw new Error('worker bind requires at least one --role <group/name> or --group <group_id>');
      }
      const setDefault = boolFlag(flags, 'default');
      const unbind = boolFlag(flags, 'unbind');
      const result = await dispatcher.roleManager.bindWorkerToTargets(
        { workerRef, roles, groups, setDefault, unbind },
        dispatcher.workerRegistry,
      );
      dispatcher.reloadRegistry();
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const verb = unbind ? 'Unbound' : 'Bound';
        console.log(`${verb} worker '${result.worker_ref}'${setDefault && !unbind ? ' (set as default)' : ''}:`);
        if (result.updated_groups.length > 0) {
          console.log(`  Groups (${result.updated_groups.length}): ${result.updated_groups.map((g) => g.id).join(', ')}`);
        }
        if (result.updated_roles.length > 0) {
          console.log(`  Roles (${result.updated_roles.length}): ${result.updated_roles.map((r) => r.id).join(', ')}`);
        }
      }
      break;
    }
    default:
      throw new Error(`Unknown worker subcommand: ${sub}`);
  }
}

async function cmdNode(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      await dispatcher.init({ recoverOrphaned: false });
      const res = await dispatcher.listNodes({ forceRefresh: true });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(
        `[local] ${res.local.node_id}  profile=${res.local.profile}  device=${res.local.device.platform}/${res.local.device.arch}(${res.local.device.cpu_cores}c/${res.local.device.memory_total_gb}GB)  pressure=${res.local.pressure_level}  slots=${res.local.active_model_workers}/${res.local.effective_model_limit}  queued=${res.local.queued_jobs}`,
      );
      if (res.nodes.length === 0) {
        console.log(
          `\nNo remote compute nodes configured yet (${dispatcher.nodeFederation.configPath}).\nRun \`kdk node add <id> --url https://<peer>.ts.net --token '\${PEER_TOKEN}'\` to federate nodes.`,
        );
        return;
      }
      console.log('');
      for (const n of res.nodes) {
        const layers = n.info?.worker_health?.readiness_layers;
        const layerStr = layers
          ? ` layers=N:${layers.node.state}/T:${layers.tool.state}/W:${layers.worker.state}`
          : '';
        const statusStr = n.online
          ? `ONLINE (${n.latency_ms}ms, pressure=${n.info?.pressure_level ?? '?'}, slots=${n.info?.active_model_workers ?? 0}/${n.info?.effective_model_limit ?? 0}${layerStr})`
          : `OFFLINE (${n.error ?? 'unreachable'})`;
        console.log(
          `${n.id.padEnd(16)} [${n.enabled ? 'ON ' : 'OFF'}] ${n.trust_zone.padEnd(12)} prio=${String(n.priority).padStart(3)} ${n.readonly_only ? '[RO] ' : '     '}${n.url}  -> ${statusStr}`,
        );
      }
      break;
    }
    case 'add': {
      const id = positionals[1];
      const url = strFlag(flags, 'url');
      if (!id || !url) {
        throw new Error(
          'node add requires <id> and --url <https://...> (optional: --token, --trust-zone, --priority, --readonly, --dev, --no-auto-deploy, --workspace, --tags, --allow-private-http)',
        );
      }
      const tagsRaw = strFlag(flags, 'tags');
      const tags = tagsRaw
        ? tagsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const readonlyOnly = boolFlag(flags, 'readonly') || boolFlag(flags, 'read-only');
      const isDev = boolFlag(flags, 'dev');
      const noAutoDeploy = boolFlag(flags, 'no-auto-deploy');
      const existing = dispatcher.nodeFederation.getNode(id);
      const deploymentTransport =
        existing?.deployment_transport ??
        (!readonlyOnly && !isDev && !noAutoDeploy
          ? { provider: 'kdk_agent' as const, control_channel_id: `federation:${id}` }
          : undefined);
      const saved = await dispatcher.nodeFederation.saveNode({
        id,
        title: strFlag(flags, 'title') ?? id,
        url,
        token: strFlag(flags, 'token'),
        readonly_only: readonlyOnly,
        trust_zone: (strFlag(flags, 'trust-zone') ?? 'private_lan') as NodeTrustZone,
        allow_private_http: boolFlag(flags, 'allow-private-http'),
        priority: strFlag(flags, 'priority') ? Number(strFlag(flags, 'priority')) : 0,
        tags,
        default_workspace: strFlag(flags, 'workspace'),
        timeout_seconds: strFlag(flags, 'timeout') ? Number(strFlag(flags, 'timeout')) : 300,
        description: strFlag(flags, 'description'),
        ...(deploymentTransport ? { deployment_transport: deploymentTransport } : {}),
      });

      const profilesPath = path.join(path.dirname(dispatcher.nodeFederation.configPath), 'deployment-profiles.yaml');
      const profileStore = new DeploymentProfileStore(profilesPath);
      const registeredNodes = dispatcher.nodeFederation.listNodes();
      const existingProfile = profileStore.getProfile(saved.id, registeredNodes);
      let savedProfile: DeploymentProfileV1 | null = null;
      let autoDeployNote = '';
      let probe: Awaited<ReturnType<typeof dispatcher.nodeFederation.probeNode>> | null = null;
      const existingInstallRootInvalid = Boolean(
        existingProfile && !isSafeDeploymentInstallRoot(existingProfile.platform.os, existingProfile.install.install_root),
      );

      if (!existingProfile || isDev || noAutoDeploy || existingInstallRootInvalid) {
        probe = await dispatcher.nodeFederation
          .probeNode(saved.id, { forceRefresh: true, timeoutMs: 3000 })
          .catch(() => null);
        const rawPlatform = probe?.online ? probe.info?.device?.platform : undefined;
        const rawArch = probe?.online ? probe.info?.device?.arch : undefined;

        if ((probe?.online && rawPlatform) || isDev || noAutoDeploy || existingInstallRootInvalid) {
          const osKey = rawPlatform
            ? rawPlatform === 'win32'
              ? 'windows'
              : rawPlatform === 'darwin'
                ? 'macos'
                : 'linux'
            : existingProfile?.platform.os ?? 'linux';
          const adapterKey =
            osKey === 'windows'
              ? 'windows_scheduled_task'
              : osKey === 'macos'
                ? 'macos_launchd'
                : 'linux_systemd';
          const managerKey =
            osKey === 'windows'
              ? 'scheduled_task'
              : osKey === 'macos'
                ? 'launchd'
                : 'systemd';
          const serviceName =
            osKey === 'windows'
              ? 'KestrelDockServe'
              : osKey === 'macos'
                ? 'com.kestreldock.serve'
                : 'kdk-serve.service';
          const safeArch = rawArch && /^[A-Za-z0-9._-]{1,32}$/.test(rawArch)
            ? rawArch
            : existingProfile?.platform.architecture ?? 'x64';
          const deployEnabled = existingProfile
            ? existingProfile.deploy_enabled && !(isDev || noAutoDeploy || readonlyOnly)
            : !(isDev || noAutoDeploy || readonlyOnly);
          const requestedInstallRoot = existingProfile?.install.install_root;
          const resolvedInstallRoot = resolveDeploymentInstallRoot(osKey, requestedInstallRoot);
          const installRoot = resolvedInstallRoot.path;
          const installRootSource = resolvedInstallRoot.source;

          savedProfile = await profileStore.saveProfile(
            {
              schema_version: 1,
              node_id: saved.id,
              owner: existingProfile?.owner ?? { scope: 'platform' },
              deploy_enabled: deployEnabled,
              purpose: isDev ? 'development' : existingProfile?.purpose ?? 'production',
              platform: { os: osKey, architecture: safeArch, runtime: managerKey },
              adapter: adapterKey,
              channel: isDev ? 'development' : existingProfile?.channel ?? 'stable',
              install: {
                service_name: existingProfile?.install.service_name ?? serviceName,
                service_manager: managerKey,
                install_root: installRoot,
              },
              secret_refs: existingProfile?.secret_refs ?? [],
            },
            registeredNodes,
          );
          autoDeployNote = deployEnabled
            ? ` auto_deploy=enabled(${osKey}/${safeArch}) install_root=${installRoot}(${installRootSource})`
            : ` auto_deploy=disabled(${isDev ? 'dev' : readonlyOnly ? 'readonly' : 'opt-out'}) install_root=${installRoot}(${installRootSource})`;
        } else {
          autoDeployNote = ' auto_deploy=default_managed(offline; will sync via federation_agent once online)';
        }
      } else {
        autoDeployNote = ` auto_deploy=${existingProfile.deploy_enabled ? 'enabled(existing)' : 'disabled(existing)'}`;
        if (saved.deployment_transport?.provider === 'kdk_agent') {
          probe = await dispatcher.nodeFederation
            .probeNode(saved.id, { forceRefresh: true, timeoutMs: 3000 })
            .catch(() => null);
        }
      }

      const unmanagedGuidance =
        saved.deployment_transport?.provider === 'kdk_agent' &&
        probe?.online &&
        probe.info?.deployment_runtime?.managed === false
          ? formatUnmanagedAgentNodeGuidance(saved.id, probe.info?.device?.platform)
          : null;

      console.log(
        asJson
          ? JSON.stringify(
              {
                ...saved,
                deployment_profile: savedProfile ?? existingProfile ?? null,
                ...(unmanagedGuidance
                  ? {
                      unmanaged_warning: unmanagedGuidance.warning,
                      remediation_commands: unmanagedGuidance.commands,
                    }
                  : {}),
              },
              null,
              2,
            )
          : `Saved compute node '${saved.id}' (${saved.url}, trust_zone=${saved.trust_zone}, readonly=${saved.readonly_only}${autoDeployNote}) -> ${dispatcher.nodeFederation.configPath}`,
      );
      if (!asJson && unmanagedGuidance) {
        console.warn(unmanagedGuidance.warning);
      }
      break;
    }
    case 'test': {
      const id = positionals[1];
      if (!id) throw new Error('node test requires <id>');
      const probe = await dispatcher.nodeFederation.probeNode(id, { forceRefresh: true });
      if (asJson) {
        console.log(JSON.stringify(probe, null, 2));
      } else if (probe.online && probe.info) {
        console.log(
          `[OK] node '${id}' (${probe.info.node_id}) reachable in ${probe.latencyMs}ms · profile=${probe.info.profile} · pressure=${probe.info.pressure_level} · slots=${probe.info.active_model_workers}/${probe.info.effective_model_limit} · roles=${probe.info.enabled_roles.length}`,
        );
      } else {
        console.log(`[FAIL] node '${id}': ${probe.error ?? 'unreachable'}`);
        process.exitCode = 1;
      }
      break;
    }
    case 'enable':
    case 'disable': {
      const id = positionals[1];
      if (!id) throw new Error(`node ${sub} requires <id>`);
      const updated = await dispatcher.nodeFederation.setNodeEnabled(id, sub === 'enable');
      console.log(
        asJson
          ? JSON.stringify(updated, null, 2)
          : `Compute node '${updated.id}' is now ${updated.enabled ? 'ENABLED' : 'DISABLED'}.`,
      );
      break;
    }
    case 'restart': {
      const id = positionals[1];
      if (!id) throw new Error('node restart requires <id>');
      const reason = strFlag(flags, 'reason');
      const delayRaw = strFlag(flags, 'delay-ms');
      const delayMs =
        delayRaw !== undefined && Number.isFinite(Number(delayRaw)) ? Number(delayRaw) : undefined;
      const waitTimeoutRaw = strFlag(flags, 'wait-timeout');
      const waitTimeoutMs =
        waitTimeoutRaw !== undefined && Number.isFinite(Number(waitTimeoutRaw))
          ? Math.max(2, Number(waitTimeoutRaw)) * 1000
          : undefined;
      const waitForOnline = !boolFlag(flags, 'no-wait');
      const res = await dispatcher.nodeFederation.restartNode(id, {
        ...(reason ? { reason } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
        waitForOnline,
        ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const prefix = res.waited && res.online_after_restart === false ? '[WARN]' : '[OK]';
        console.log(`${prefix} ${res.message}`);
      }
      if (res.waited && res.online_after_restart === false) {
        process.exitCode = 1;
      }
      break;
    }
    case 'remove':
    case 'delete': {
      const id = positionals[1];
      if (!id) throw new Error(`node ${sub} requires <id>`);
      const res = await dispatcher.nodeFederation.deleteNode(id);
      console.log(
        asJson
          ? JSON.stringify(res, null, 2)
          : res.removed
            ? `Removed compute node '${id}'.`
            : `Compute node '${id}' not found.`,
      );
      break;
    }
    default:
      throw new Error(`Unknown node subcommand: ${sub}`);
  }
}

async function cmdDispatch(
  dispatcher: KestrelDockDispatcher,
  flags: Record<string, string | boolean>,
): Promise<void> {
  await dispatcher.init();
  const role = strFlag(flags, 'role');
  const task = strFlag(flags, 'task');
  if (!role || !task) {
    throw new Error('dispatch requires --role <name> and --task <text>');
  }

  const targetNode = strFlag(flags, 'node');
  const project = strFlag(flags, 'project');
  const explicitWorkspace = strFlag(flags, 'workspace');
  const workspace =
    explicitWorkspace ??
    (!project && (!targetNode || targetNode === 'local') ? process.cwd() : undefined);
  const tool = strFlag(flags, 'tool');
  const pattern = strFlag(flags, 'pattern');
  const baseRevision = strFlag(flags, 'base-revision');
  const pathsRaw = strFlag(flags, 'paths');
  const paths = pathsRaw
    ? pathsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const waitSec = strFlag(flags, 'wait')
    ? Number(strFlag(flags, 'wait'))
    : dispatcher.config.dispatcher.maxWaitSeconds;
  const sync = boolFlag(flags, 'sync');

  const inputs: Record<string, unknown> = {};
  if (workspace) inputs['workspace'] = workspace;
  if (baseRevision) inputs['base_revision'] = baseRevision;
  if (paths) inputs['paths'] = paths;
  if (tool) inputs['tool'] = tool;
  if (pattern) inputs['tool_args'] = { pattern };

  let view = await dispatcher.dispatchTask({
    role,
    task,
    ...(project ? { project } : {}),
    ...(targetNode ? { target_node: targetNode } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    wait_seconds: Math.min(waitSec, dispatcher.config.dispatcher.maxWaitSeconds),
  });

  if (sync) {
    while (
      view.status === 'queued' ||
      view.status === 'preparing' ||
      view.status === 'running' ||
      view.status === 'validating' ||
      view.status === 'retry_wait'
    ) {
      const waited = await dispatcher.waitForTasks([view.run_id], 'all', 25);
      if (waited.tasks[0]) view = waited.tasks[0];
    }
  }

  console.log(JSON.stringify(view, null, 2));
}

function cmdTasks(
  dispatcher: KestrelDockDispatcher,
  flags: Record<string, string | boolean>,
): void {
  const tasks = dispatcher.listTasks({
    role: strFlag(flags, 'role'),
    status: strFlag(flags, 'status') as TaskStatus | undefined,
    limit: strFlag(flags, 'limit') ? Number(strFlag(flags, 'limit')) : 20,
  });

  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(tasks, null, 2));
    return;
  }
  if (tasks.length === 0) {
    console.log('No tasks found.');
    return;
  }
  for (const t of tasks) {
    const dur = t.metrics?.totalMs ? `${t.metrics.totalMs}ms` : '-';
    console.log(
      `${t.run_id}  ${t.status.padEnd(10)}  ${(t.fulfillment ?? '-').padEnd(12)}  ${t.role.padEnd(11)}  ${dur.padEnd(8)}  ${(t.summary ?? t.error?.message ?? '').slice(0, 72)}`,
    );
  }
}

async function cmdLogs(
  dispatcher: KestrelDockDispatcher,
  runId: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (!runId) throw new Error('logs requires <run_id>');
  if (!dispatcher.stateStore.getTask(runId)) throw new Error(`Task not found: ${runId}`);
  const follow = boolFlag(flags, 'follow');

  if (!boolFlag(flags, 'raw')) {
    // SQLite task_events is the authoritative audit journal. The JSONL file is
    // only a bounded, disposable mirror and may contain only the newest segment.
    let cursor = 0;
    const printNew = () => {
      let events;
      do {
        events = dispatcher.stateStore.getEvents(runId, 500, cursor);
        for (const event of events) {
          process.stdout.write(JSON.stringify({
            ts: event.ts,
            event: event.eventType,
            ...event.payload,
          }) + '\n');
          cursor = event.id;
        }
      } while (events.length === 500);
    };

    printNew();
    if (follow) {
      await new Promise<void>((resolve) => {
        const timer = setInterval(printNew, 500);
        const stop = () => {
          clearInterval(timer);
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    }
    return;
  }

  const runDir = dispatcher.stateStore.getRunDir(runId);
  const filePath = path.join(runDir, 'worker.log');
  if (!fs.existsSync(filePath)) throw new Error(`Log file not found: ${filePath}`);

  let offset = 0;
  let fileIdentity: string | null = null;
  const printNew = () => {
    let fd: number;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      // Inspect and read the same descriptor so a concurrent rename cannot
      // make the offset refer to a different inode between stat and open.
      const stat = fs.fstatSync(fd);
      const nextIdentity = String(stat.dev) + ':' + String(stat.ino);
      if (fileIdentity !== null && (fileIdentity !== nextIdentity || stat.size < offset)) offset = 0;
      fileIdentity = nextIdentity;
      if (stat.size <= offset) return;
      const buf = Buffer.alloc(stat.size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
      offset += bytesRead;
      if (bytesRead > 0) process.stdout.write(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  };

  printNew();
  if (follow) {
    await new Promise<void>((resolve) => {
      const timer = setInterval(printNew, 500);
      const stop = () => {
        clearInterval(timer);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }
}

async function cmdBenchmark(
  dispatcher: KestrelDockDispatcher,
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const validSuites = new Set<BenchmarkSuiteName>([
    'smoke',
    'concurrency',
    'thinking',
    'e2e',
  ]);
  const suiteRaw = strFlag(flags, 'suite') ?? 'smoke,concurrency,thinking';
  let suites: BenchmarkSuiteName[];
  if (suiteRaw.trim().toLowerCase() === 'all') {
    suites = ['smoke', 'concurrency', 'thinking', 'e2e'];
  } else {
    suites = suiteRaw
      .split(',')
      .map((s) => s.trim().toLowerCase() as BenchmarkSuiteName)
      .filter((s) => validSuites.has(s));
    if (suites.length === 0) {
      throw new Error(
        `Invalid --suite "${suiteRaw}". Expected comma-separated subset of: smoke, concurrency, thinking, e2e, or all.`,
      );
    }
  }

  const concRaw = strFlag(flags, 'concurrency');
  const concurrencyLevels = concRaw
    ? concRaw
        .split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isFinite(n) && n >= 1)
    : [1, 2, 4];

  const e2eLimitRaw = strFlag(flags, 'e2e-limit');
  const e2eLimit = e2eLimitRaw ? Number.parseInt(e2eLimitRaw, 10) : undefined;

  const report = await runPhase0Benchmark(dispatcher, {
    suites,
    concurrencyLevels,
    samplesPath: strFlag(flags, 'samples'),
    workspacePath: strFlag(flags, 'workspace'),
    outDir: strFlag(flags, 'out'),
    e2eLimit: e2eLimit && Number.isFinite(e2eLimit) ? e2eLimit : undefined,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(renderBenchmarkMarkdown(report));
  if (report.reportPaths) {
    console.log(`Saved JSON report:     ${report.reportPaths.jsonPath}`);
    console.log(`Saved Markdown report: ${report.reportPaths.markdownPath}`);
  }
}

function cmdAntigravityConfig(dispatcher: KestrelDockDispatcher): void {
  const entryJs = path.join(
    dispatcher.config.projectRoot,
    'dist',
    'dispatcher',
    'cli',
    'index.js',
  );
  const snippet = {
    mcpServers: {
      kestreldock: {
        command: process.execPath,
        args: [entryJs, 'mcp', '--profile', dispatcher.config.profileName],
        env: {
          KESTRELDOCK_HOME: dispatcher.config.projectRoot,
        },
      },
    },
  };
  console.log(JSON.stringify(snippet, null, 2));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === 'help' || parsed.command === '--help' || parsed.command === '-h') {
    printHelp(boolFlag(parsed.flags, 'all'));
    return;
  }
  if (
    parsed.command === 'version' ||
    parsed.command === '--version' ||
    parsed.command === '-v' ||
    parsed.command === '-V'
  ) {
    if (boolFlag(parsed.flags, 'json')) {
      console.log(JSON.stringify({ name: 'kestreldock', version: KESTRELDOCK_VERSION }));
    } else {
      console.log(`v${KESTRELDOCK_VERSION}`);
    }
    return;
  }

  const profileName = strFlag(parsed.flags, 'profile');
  const projectRoot = strFlag(parsed.flags, 'home');
  const asJson = boolFlag(parsed.flags, 'json');

  const serveModeRaw = parsed.command === 'serve' ? strFlag(parsed.flags, 'mode') : undefined;
  if (serveModeRaw !== undefined) {
    const { resolveRuntimeModeToEdition } = await import('../core/edition-profile.js');
    const mappedEdition = resolveRuntimeModeToEdition(serveModeRaw);
    if (mappedEdition) {
      process.env['KESTRELDOCK_EDITION'] = mappedEdition;
    }
  }

  const dispatcher = createRuntimeDispatcher({ projectRoot, profileName });

  if (parsed.command === 'mcp') {
    if (strFlag(parsed.flags, 'transport') === 'http') {
      // Alias `kdk mcp --transport http` -> `kdk serve`
      parsed.command = 'serve';
    } else {
      await runMcpStdioServer(dispatcher);
      return;
    }
  }

  if (parsed.command === 'serve') {
    const port = strFlag(parsed.flags, 'port')
      ? Number.parseInt(strFlag(parsed.flags, 'port')!, 10)
      : 8790;
    const host = strFlag(parsed.flags, 'host') ?? '127.0.0.1';
    const nodeId = strFlag(parsed.flags, 'node-id');
    const publicUrl = strFlag(parsed.flags, 'public-url');
    const allowWsRaw = strFlag(parsed.flags, 'allow-workspace');
    const allowedWorkspaces = allowWsRaw
      ? allowWsRaw
          .split(/[;,]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const readOnlyOnly = boolFlag(parsed.flags, 'read-only') || boolFlag(parsed.flags, 'readonly');
    const token = strFlag(parsed.flags, 'token');

    let stopServe: ((exitCode?: number) => Promise<void>) | null = null;
    const remote = new KestrelDockRemoteServer(dispatcher, {
      host,
      port,
      nodeId,
      publicUrl,
      allowedWorkspaces,
      readOnlyOnly,
      token,
      onRestartRequested: async (meta) => {
        console.log(
          `[kestreldock] Graceful restart requested by '${meta.requestedBy}'${meta.reason ? ` (${meta.reason})` : ''}; exiting with code ${meta.exitCode}...`,
        );
        if (stopServe) {
          await stopServe(meta.exitCode);
        } else {
          process.exit(meta.exitCode);
        }
      },
    });
    const info = await remote.start();
    const managedInstallRoot = process.env['KDK_INSTALL_ROOT']?.trim();
    const managedReleaseDir = process.env['KDK_RELEASE_DIR']?.trim() || undefined;
    if (managedInstallRoot) {
      try {
        const promo = promotePendingRelease(managedInstallRoot, managedReleaseDir);
        if (promo.promoted && promo.pointer) {
          console.log(
            `[kestreldock] Promoted pending release '${promo.pointer.active}' -> active (previous='${promo.previousActive ?? 'none'}')`,
          );
        }
      } catch (err) {
        console.warn(
          `[kestreldock] Warning: failed to promote active-release.json in '${managedInstallRoot}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    console.log(`KestrelDock Remote MCP Gateway listening at ${info.url}`);
    console.log(`  Node ID:            ${info.nodeId}`);
    console.log(`  Deployment Mode:    ${process.env['KESTRELDOCK_EDITION'] === 'lite' ? 'edge (lite runtime)' : 'full'}`);
    console.log(`  Profile:            ${dispatcher.config.profileName}`);
    console.log(`  MCP Endpoint:       ${info.mcpUrl}`);
    console.log(`  Read-Only MCP:      ${info.mcpReadOnlyUrl}`);
    console.log(`  Federation Info:    ${info.url}/federation/info`);
    console.log(`  Allowed Workspaces: ${info.allowedWorkspaces.join(', ')}`);
    console.log(`  User Data Dir:      ${dispatcher.config.paths.userDataDir} (outputs/ & conversations/)`);
    console.log(`  Gateway Auth File:  ${remote.authStore.configPath}`);
    console.log(`  Tip: run \`kdk client create\` (OAuth Client ID/Secret), \`kdk pair\` (2-min code), or \`kdk token\`.`);

    await new Promise<void>((resolve) => {
      let stopping = false;
      const stop = async (exitCode?: number) => {
        if (stopping) return;
        stopping = true;
        const forceExitTimer =
          typeof exitCode === 'number'
            ? setTimeout(() => process.exit(exitCode), 5000)
            : null;
        forceExitTimer?.unref();
        try {
          await remote.close();
          dispatcher.shutdown();
        } finally {
          if (forceExitTimer) clearTimeout(forceExitTimer);
          if (typeof exitCode === 'number') {
            process.exitCode = exitCode;
          }
          resolve();
        }
      };
      stopServe = stop;
      process.once('SIGINT', () => void stop());
      process.once('SIGTERM', () => void stop());
    });
    return;
  }

  if (parsed.command === 'web') {
    const port = strFlag(parsed.flags, 'port')
      ? Number.parseInt(strFlag(parsed.flags, 'port')!, 10)
      : 8787;
    const host = strFlag(parsed.flags, 'host') ?? '127.0.0.1';
    const allowRemote = boolFlag(parsed.flags, 'allow-remote');
    const shouldOpen = boolFlag(parsed.flags, 'open');
    const web = new KestrelDockWebServer(dispatcher, { host, port, allowRemote });
    const info = await web.start();
    console.log(
      `KestrelDock Web dashboard listening at ${info.url} (profile=${dispatcher.config.profileName})`,
    );
    if (shouldOpen) {
      openBrowserUrl(info.url);
    }
    await new Promise<void>((resolve) => {
      const stop = async () => {
        await web.close();
        dispatcher.shutdown();
        resolve();
      };
      process.once('SIGINT', () => void stop());
      process.once('SIGTERM', () => void stop());
    });
    return;
  }

  try {
    switch (parsed.command) {
      case 'setup':
        await dispatcher.init({ recoverOrphaned: false });
        await runInteractiveSetup(dispatcher);
        break;
      case 'doctor': {
        await dispatcher.init({ recoverOrphaned: false });
        const report = await runDoctorCheck(dispatcher);
        if (asJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatDoctorReport(report));
        }
        break;
      }
      case 'update':
      case 'upgrade': {
        if (boolFlag(parsed.flags, 'help') || parsed.positionals[0] === 'help') {
          console.log(`Usage: kdk update [vX.Y.Z] [options]  (alias: kdk upgrade)

Auto-detects node identity (Hub / Hub-managed member / standalone) to recommend
upgrading via Hub or directly from GitHub, with manual interactive or flag choice.

Options:
  --source <auto|hub|github>   Upgrade source (default: auto)
  --check | --dry-run          Preview target version & plan without modifying files
  --version <vX.Y.Z>           Pin target release tag (alias: --tag)
  --scope <self|hub|nodes|all> Hub-node rollout scope (default: self)
  --nodes <id1,id2>            Comma-separated target node IDs for Hub/fleet rollout
  --hub-url <url>              Explicit Hub origin (pair with --hub-token)
  --hub-token <token>          Explicit Hub Bearer token
  --repo <owner/repo>          Override GitHub repo (default: ShawnZhang82/KestrelDock)
  --force                      Reinstall even when already on target version
  --no-restart                 Install/stage files without restarting background services
  --yes | -y                   Skip interactive menus and confirmation prompts
  --json                       Output machine-readable JSON`);
          break;
        }
        await dispatcher.init({ recoverOrphaned: false });
        const rawSource = strFlag(parsed.flags, 'source');
        const rawScope = strFlag(parsed.flags, 'scope');
        const rawTag = strFlag(parsed.flags, 'version') ?? strFlag(parsed.flags, 'tag') ?? parsed.positionals[0];
        const normalizedTag = rawTag?.trim()
          ? (rawTag.trim().startsWith('v') ? rawTag.trim() : `v${rawTag.trim()}`)
          : undefined;
        const rawNodes = strFlag(parsed.flags, 'nodes');
        const targetNodes = rawNodes
          ? rawNodes.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const result = await runKdkUpdateCommand(dispatcher, {
          source: normalizeUpdateSourceOption(rawSource),
          scope: normalizeUpdateScopeOption(rawScope),
          targetTag: normalizedTag,
          targetNodes,
          repo: strFlag(parsed.flags, 'repo'),
          hubUrl: strFlag(parsed.flags, 'hub-url'),
          hubToken: strFlag(parsed.flags, 'hub-token'),
          checkOnly: boolFlag(parsed.flags, 'check') || boolFlag(parsed.flags, 'dry-run'),
          force: boolFlag(parsed.flags, 'force'),
          restartServices: !boolFlag(parsed.flags, 'no-restart'),
          yes: boolFlag(parsed.flags, 'yes'),
          json: asJson,
        });
        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatKdkUpdateSummary(result));
        }
        if (!result.ok) {
          process.exitCode = 1;
        }
        break;
      }
      case 'status':
        await cmdStatus(dispatcher, asJson);
        break;
      case 'roles':
        cmdRoles(dispatcher, parsed.flags, asJson);
        break;
      case 'group':
        await cmdGroup(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'role':
        await cmdRole(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'skill':
      case 'skills':
        await cmdSkill(dispatcher, parsed.positionals, asJson);
        break;
      case 'mcp-server':
      case 'mcps':
        await cmdMcpServer(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'worker':
      case 'workers':
        await cmdWorker(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'backend':
      case 'backends': {
        const sub = (parsed.positionals[0] ?? 'list').trim().toLowerCase();
        if (sub === 'list' || sub === 'health') {
          const snap = dispatcher.backendStore.getPublicSnapshot();
          const pool = dispatcher.getBackendPoolHealth(strFlag(parsed.flags, 'backend'));
          console.log(JSON.stringify({ ...snap, pool_health: pool }, null, 2));
        } else if (sub === 'probe') {
          const backendName = parsed.positionals[1]?.trim();
          if (!backendName) {
            throw new Error('Usage: kdk backends probe <backend_name> [--model <model_id>] [--force]');
          }
          const singleModel = strFlag(parsed.flags, 'model');
          const summary = await dispatcher.probeBackendModels(backendName, {
            modelIds: singleModel ? [singleModel] : undefined,
            force: boolFlag(parsed.flags, 'force') || Boolean(singleModel),
            checkTools: !boolFlag(parsed.flags, 'no-tools-check'),
          });
          console.log(JSON.stringify(summary, null, 2));
        } else if (sub === 'model') {
          const action = (parsed.positionals[1] ?? '').trim().toLowerCase();
          const backendName = parsed.positionals[2]?.trim();
          const modelId = parsed.positionals[3]?.trim();
          if (!['enable', 'disable'].includes(action) || !backendName || !modelId) {
            throw new Error('Usage: kdk backends model enable|disable <backend_name> <model_id>');
          }
          const updated = dispatcher.setBackendModelEnabled(backendName, modelId, action === 'enable');
          console.log(JSON.stringify({ ok: true, backend: updated.name, model_id: modelId, enabled: action === 'enable' }, null, 2));
        } else {
          throw new Error(`Unknown backends subcommand '${sub}'. Use: list | health | probe | model enable|disable`);
        }
        break;
      }
      case 'node':
      case 'nodes':
        await cmdNode(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'workflow':
      case 'workflows':
        await cmdWorkflow(dispatcher, parsed.positionals, parsed.flags, asJson);
        break;
      case 'schedule':
      case 'schedules': {
        const sub = parsed.positionals[0] ?? 'list';
        if (sub === 'list') {
          const schedules = dispatcher.listSchedules();
          if (asJson) {
            console.log(JSON.stringify({ schedules }, null, 2));
          } else if (schedules.length === 0) {
            console.log('No resident or scheduled agents configured.');
          } else {
            for (const s of schedules) {
              const state = s.circuitState === 'open' ? 'circuit_open' : s.enabled ? 'enabled' : 'paused';
              const trig = s.triggerKind === 'cron' ? `cron:${s.cronExpr}` : s.triggerKind === 'interval' ? `every:${s.intervalSeconds}s` : `event:${s.eventType}`;
              console.log(`${s.scheduleId}  [${state}]  ${s.name}  (${s.targetKind}:${s.targetId})  ${trig}  next=${s.nextRunAt ?? '-'}`);
            }
          }
        } else if (sub === 'create') {
          const name = strFlag(parsed.flags, 'name') ?? parsed.positionals[1];
          const targetKind = (strFlag(parsed.flags, 'target-kind') === 'workflow' ? 'workflow' : 'agent') as 'agent' | 'workflow';
          const targetId = strFlag(parsed.flags, 'target') ?? strFlag(parsed.flags, 'target-id');
          if (!name || !targetId) {
            throw new Error('Usage: kdk schedule create --name <name> --target <role|agent|workflow> [--target-kind agent|workflow] [--cron "0 9 * * *" | --interval 900 | --event <type>] [--preflight <tool>] [--prompt <text>]');
          }
          const cronExpr = strFlag(parsed.flags, 'cron');
          const intervalStr = strFlag(parsed.flags, 'interval');
          const eventType = strFlag(parsed.flags, 'event');
          const triggerKind = eventType ? 'event' : intervalStr ? 'interval' : 'cron';
          const created = dispatcher.createSchedule({
            name,
            targetKind,
            targetId,
            triggerKind,
            cronExpr: triggerKind === 'cron' ? (cronExpr ?? '0 9 * * *') : null,
            intervalSeconds: triggerKind === 'interval' ? Number(intervalStr) : null,
            eventType: triggerKind === 'event' ? eventType : null,
            timezone: strFlag(parsed.flags, 'tz') ?? 'UTC',
            preflightTool: strFlag(parsed.flags, 'preflight') ?? null,
            memoryNamespace: strFlag(parsed.flags, 'memory-ns') ?? null,
            taskPrompt: strFlag(parsed.flags, 'prompt') ?? null,
          });
          console.log(JSON.stringify({ schedule: created }, null, 2));
        } else if (sub === 'enable' || sub === 'disable') {
          const id = parsed.positionals[1];
          if (!id) throw new Error(`Usage: kdk schedule ${sub} <schedule_id>`);
          const updated = dispatcher.updateSchedule(id, { enabled: sub === 'enable' });
          if (!updated) throw new Error(`Schedule not found: ${id}`);
          console.log(JSON.stringify({ schedule: updated }, null, 2));
        } else if (sub === 'reset-circuit') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('Usage: kdk schedule reset-circuit <schedule_id>');
          const updated = dispatcher.resetScheduleCircuit(id);
          if (!updated) throw new Error(`Schedule not found: ${id}`);
          console.log(JSON.stringify({ schedule: updated }, null, 2));
        } else if (sub === 'trigger') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('Usage: kdk schedule trigger <schedule_id> [--skip-preflight]');
          const run = await dispatcher.triggerScheduleNow(id, {
            reason: 'manual',
            skipPreflight: boolFlag(parsed.flags, 'skip-preflight'),
          });
          console.log(JSON.stringify({ run }, null, 2));
        } else if (sub === 'runs') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('Usage: kdk schedule runs <schedule_id>');
          const runs = dispatcher.listScheduleRuns(id, { limit: Number(strFlag(parsed.flags, 'limit') ?? 30) });
          console.log(JSON.stringify({ scheduleId: id, runs }, null, 2));
        } else if (sub === 'delete') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('Usage: kdk schedule delete <schedule_id>');
          const ok = dispatcher.deleteSchedule(id);
          if (!ok) throw new Error(`Schedule not found: ${id}`);
          console.log(JSON.stringify({ deleted: true, scheduleId: id }, null, 2));
        } else {
          throw new Error(`Unknown schedule subcommand '${sub}'. Use: list | create | enable | disable | trigger | runs | reset-circuit | delete`);
        }
        break;
      }
      case 'memory': {
        const sub = parsed.positionals[0] ?? 'list';
        if (sub === 'list') {
          const ns = parsed.positionals[1];
          if (!ns) {
            console.log(JSON.stringify({ namespaces: dispatcher.listAgentMemoryNamespaces() }, null, 2));
          } else {
            console.log(JSON.stringify({ namespace: ns, entries: dispatcher.listAgentMemoryEntries(ns) }, null, 2));
          }
        } else if (sub === 'get') {
          const ns = parsed.positionals[1];
          const key = parsed.positionals[2];
          if (!ns || !key) throw new Error('Usage: kdk memory get <namespace> <key>');
          const entry = dispatcher.getAgentMemoryEntry(ns, key);
          if (!entry) throw new Error(`Memory entry not found: ${ns}/${key}`);
          console.log(JSON.stringify({ entry }, null, 2));
        } else if (sub === 'set') {
          const ns = parsed.positionals[1];
          const key = parsed.positionals[2];
          const rawVal = parsed.positionals[3];
          if (!ns || !key || rawVal === undefined) {
            throw new Error('Usage: kdk memory set <namespace> <key> <value_or_json> [--kind cursor|episodic|semantic]');
          }
          let val: unknown = rawVal;
          try {
            val = JSON.parse(rawVal);
          } catch {
            // keep string
          }
          const kindRaw = strFlag(parsed.flags, 'kind') ?? 'episodic';
          const kind = kindRaw === 'cursor' ? 'cursor' : kindRaw === 'semantic' ? 'semantic' : 'episodic';
          const entry = dispatcher.putAgentMemoryEntry({ namespace: ns, entryKey: key, kind, value: val });
          console.log(JSON.stringify({ entry }, null, 2));
        } else if (sub === 'delete') {
          const ns = parsed.positionals[1];
          const key = parsed.positionals[2];
          if (!ns || !key) throw new Error('Usage: kdk memory delete <namespace> <key>');
          const ok = dispatcher.deleteAgentMemoryEntry(ns, key);
          console.log(JSON.stringify({ deleted: ok, namespace: ns, key }, null, 2));
        } else {
          throw new Error(`Unknown memory subcommand '${sub}'. Use: list | get | set | delete`);
        }
        break;
      }
      case 'hygiene': {
        const dryRun = boolFlag(parsed.flags, 'dry-run');
        const maxAgeMin = strFlag(parsed.flags, 'max-age-minutes');
        const maxAgeMs =
          maxAgeMin !== undefined && Number.isFinite(Number(maxAgeMin)) && Number(maxAgeMin) >= 0
            ? Math.round(Number(maxAgeMin) * 60_000)
            : undefined;
        const report = await dispatcher.runRuntimeHygiene({ dryRun, maxAgeMs });
        console.log(JSON.stringify(report, null, 2));
        break;
      }
      case 'backup': {
        const sub = parsed.positionals[0] ?? 'create';
        if (sub === 'create') {
          const defaultDir = path.join(
            dispatcher.config.paths.userDataDir,
            'backups',
            `backup-${new Date().toISOString().replace(/[:.]/g, '-')}`,
          );
          const outDir =
            strFlag(parsed.flags, 'out') ??
            strFlag(parsed.flags, 'output') ??
            parsed.positionals[1] ??
            defaultDir;
          const res = await dispatcher.createBackup(outDir, {
            includeSecrets: !boolFlag(parsed.flags, 'exclude-secrets'),
          });
          console.log(JSON.stringify(res, null, 2));
        } else if (sub === 'verify') {
          const dir = parsed.positionals[1];
          if (!dir) throw new Error('backup verify requires <backup_dir>');
          const res = await dispatcher.verifyBackup(dir);
          console.log(JSON.stringify(res, null, 2));
          if (!res.ok) process.exitCode = 1;
        } else if (sub === 'restore') {
          const dir = parsed.positionals[1];
          if (!dir) throw new Error('backup restore requires <backup_dir>');
          const res = await dispatcher.restoreBackup(dir, {
            dryRun: boolFlag(parsed.flags, 'dry-run'),
          });
          console.log(JSON.stringify(res, null, 2));
          if (!res.ok) process.exitCode = 1;
        } else {
          throw new Error(`Unknown backup subcommand '${sub}' (expected create | verify | restore)`);
        }
        break;
      }
      case 'fleet': {
        const sub = parsed.positionals[0] ?? 'status';
        const refresh = boolFlag(parsed.flags, 'refresh');
        if (sub === 'status') {
          const nodeId = strFlag(parsed.flags, 'node') ?? 'all';
          const ctx = await dispatcher.getHubFleetContext({ nodeId, forceRefresh: refresh });
          if (!ctx) throw new Error(`Unknown fleet node '${nodeId}'`);
          console.log(JSON.stringify(ctx, null, 2));
        } else if (sub === 'verify') {
          const report = await dispatcher.verifyFleetHealth({ forceRefresh: !boolFlag(parsed.flags, 'cached') });
          console.log(JSON.stringify(report, null, 2));
          if (!report.ok) process.exitCode = 1;
        } else if (sub === 'sync') {
          const targetNode = strFlag(parsed.flags, 'target');
          const targetTag = strFlag(parsed.flags, 'tag');
          const force = boolFlag(parsed.flags, 'force');
          const dryRun = boolFlag(parsed.flags, 'dry-run') || !boolFlag(parsed.flags, 'apply');
          if (dryRun) {
            const plan = await dispatcher.previewReleaseUpgrade({
              scope: 'nodes',
              targetTag,
              targetNodes: targetNode ? [targetNode] : undefined,
              force,
              forceRefresh: true,
            });
            console.log(JSON.stringify({ mode: 'dry_run', plan }, null, 2));
          } else {
            await dispatcher.startReleaseUpgrade({
              scope: 'nodes',
              targetTag,
              targetNodes: targetNode ? [targetNode] : undefined,
              force,
              confirm: true,
              restartHubServices: false,
            });
            // Poll until completion for CLI ergonomics
            while (dispatcher.getReleaseUpgradeStatus().state === 'running') {
              await new Promise((r) => setTimeout(r, 1000));
            }
            const finalJob = dispatcher.getReleaseUpgradeStatus();
            console.log(JSON.stringify({ mode: 'apply', job: finalJob }, null, 2));
            if (finalJob.state !== 'succeeded') process.exitCode = 1;
          }
        } else {
          throw new Error(`Unknown fleet subcommand '${sub}' (expected status | verify | sync)`);
        }
        break;
      }
      case 'ops': {
        const sub = parsed.positionals[0] ?? 'status';
        const opsRuntime = dispatcher.buildOpsToolRuntimeForContext({
          taskRunId: 'cli:' + randomUUID(),
          parentRunId: null,
          traceId: null,
        });
        if (sub === 'status') {
          try {
            const snap = await opsRuntime.getFleetSnapshot({
              refresh: boolFlag(parsed.flags, 'refresh'),
            });
            const snapRecord =
              snap !== null && typeof snap === 'object' && !Array.isArray(snap)
                ? (snap as Record<string, unknown>)
                : {};
            if (snapRecord['scope'] === 'unavailable' || typeof snapRecord['error_code'] === 'string') {
              const code =
                typeof snapRecord['error_code'] === 'string' ? snapRecord['error_code'] : 'unavailable';
              const detail =
                typeof snapRecord['error'] === 'string' ? snapRecord['error'] : 'fleet snapshot unavailable';
              console.error(`ops status failed (${code}): ${redactSensitiveText(detail)}`);
              process.exitCode = 1;
            } else if (asJson) {
              console.log(JSON.stringify(snapRecord, null, 2));
            } else {
              const hubId = typeof snapRecord['hub_node_id'] === 'string' ? snapRecord['hub_node_id'] : '-';
              const hubVersion =
                typeof snapRecord['hub_version'] === 'string' ? snapRecord['hub_version'] : '-';
              console.log(`Hub: ${hubId} version=${hubVersion} healthy=${snapRecord['hub_healthy'] === true}`);
              const nodes = Array.isArray(snapRecord['nodes']) ? snapRecord['nodes'] : [];
              if (nodes.length === 0) {
                console.log('  (no fleet nodes reported)');
              }
              for (const rawNode of nodes) {
                const node =
                  rawNode !== null && typeof rawNode === 'object' && !Array.isArray(rawNode)
                    ? (rawNode as Record<string, unknown>)
                    : null;
                if (!node) continue;
                const id = typeof node['id'] === 'string' ? node['id'] : '-';
                const state = node['online'] === true ? 'online' : 'offline';
                const version = typeof node['version'] === 'string' ? node['version'] : '-';
                const pressure = typeof node['pressure_level'] === 'string' ? node['pressure_level'] : '-';
                const circuit = typeof node['circuit_state'] === 'string' ? node['circuit_state'] : '-';
                console.log(
                  `[${state}] ${id}  version=${version}  pressure=${pressure}  managed=${node['managed'] === true}  circuit=${circuit}`,
                );
              }
            }
          } catch (err) {
            const code =
              err instanceof Error &&
              'code' in err &&
              typeof (err as { code?: unknown }).code === 'string'
                ? (err as { code: string }).code
                : 'unknown';
            const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
            console.error(`ops status failed (${code}): ${message}`);
            process.exitCode = 1;
          }
          if (
            !asJson &&
            !loadOpsHubConfig(dispatcher.config.paths.userDataDir)
          ) {
            console.error('提示：未配置 ops-hub.yaml，当前为本地直连视图（非全网 Hub 权威视图）。');
          }
        } else if (sub === 'autonomy') {
          const autonomyPath = path.join(dispatcher.config.paths.userDataDir, 'ops-autonomy.yaml');
          const { config, source } = loadOpsAutonomyConfig(autonomyPath);
          const circuits = Object.fromEntries(
            OPS_ACTION_KINDS.map((kind) => [kind, dispatcher.stateStore.opsGetCircuit(kind)]),
          );
          if (asJson) {
            console.log(JSON.stringify({ config, source, circuits }, null, 2));
          } else {
            console.log(`enabled=${config.enabled}  source=${source}  default_policy=${config.default_policy}`);
            for (const kind of OPS_ACTION_KINDS) {
              const action = config.actions[kind];
              const circuit = circuits[kind];
              let line = `${kind}: auto=${action?.auto === true}`;
              if (circuit?.openUntil) line += `  circuit_open_until=${circuit.openUntil}`;
              console.log(line);
            }
          }
        } else if (sub === 'ledger') {
          const limitRaw = strFlag(parsed.flags, 'limit');
          let limit = 20;
          if (limitRaw !== undefined) {
            const parsedLimit = Number(limitRaw);
            if (!Number.isInteger(parsedLimit)) {
              throw new Error('--limit must be an integer');
            }
            limit = Math.min(100, Math.max(1, parsedLimit));
          }
          const items = dispatcher.stateStore.opsListRecentLedger(limit);
          if (asJson) {
            console.log(JSON.stringify({ items }, null, 2));
          } else if (items.length === 0) {
            console.log('No ops autonomy ledger entries yet.');
          } else {
            for (const row of items) {
              console.log(
                `${row.createdAt}  ${row.actionKind}  target=${row.targetNodeId ?? '-'}  ${row.decision}  ${row.status}`,
              );
            }
          }
        } else {
          throw new Error(`Unknown ops subcommand '${sub}'. Use: status | autonomy | ledger`);
        }
        break;
      }
      case 'pair': {
        const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
        const readOnly = boolFlag(parsed.flags, 'read-only') || boolFlag(parsed.flags, 'readonly');
        const platformOperator = boolFlag(parsed.flags, 'operator') || boolFlag(parsed.flags, 'platform-operator');
        const ttl = strFlag(parsed.flags, 'ttl') ? Number(strFlag(parsed.flags, 'ttl')) : 120;
        const issued = authStore.createPairingCode({ readOnly, platformOperator, ttlSeconds: ttl });
        if (asJson) {
          console.log(JSON.stringify(issued, null, 2));
        } else {
          const scopeLabel = issued.read_only
            ? 'READ-ONLY'
            : issued.platform_operator
              ? 'FULL / PLATFORM-OPERATOR'
              : 'FULL';
          console.log(`Pairing Code (${scopeLabel}): ${issued.code}`);
          console.log(`Expires at: ${issued.expires_at} (${issued.ttl_seconds}s)`);
        }
        break;
      }
      case 'gateway': {
        const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
        const sub = parsed.positionals[0] ?? 'status';
        if (sub === 'tenancy') {
          const target = parsed.positionals[1]?.trim().toLowerCase().replace(/-/g, '_');
          if (target === 'single_owner' || target === 'multi_tenant') {
            const mode = authStore.setTenancyMode(target);
            console.log(asJson ? JSON.stringify({ tenancy_mode: mode }, null, 2) : `Gateway tenancy mode set to: ${mode}`);
          } else {
            const mode = authStore.getTenancyMode();
            console.log(asJson ? JSON.stringify({ tenancy_mode: mode }, null, 2) : `Gateway tenancy mode: ${mode}`);
          }
        } else {
          const info = {
            node_id: authStore.getNodeId(),
            tenancy_mode: authStore.getTenancyMode(),
            oauth_clients: authStore.listOAuthClients().length,
          };
          console.log(asJson ? JSON.stringify(info, null, 2) : `Node: ${info.node_id}\nTenancy Mode: ${info.tenancy_mode}\nOAuth Clients: ${info.oauth_clients}`);
        }
        break;
      }
      case 'token': {
        const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
        const action = parsed.positionals[0] ?? 'show';
        if (action === 'rotate') {
          const rotated = authStore.rotateMasterToken();
          console.log(
            asJson
              ? JSON.stringify(rotated, null, 2)
              : `Rotated gateway master token for node '${rotated.node_id}':\n${rotated.master_token}`,
          );
        } else {
          const tok = authStore.getEffectiveMasterToken();
          console.log(
            asJson
              ? JSON.stringify({ node_id: authStore.getNodeId(), master_token: tok }, null, 2)
              : tok,
          );
        }
        break;
      }
      case 'client':
      case 'oauth-client': {
        const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
        const action = parsed.positionals[0] ?? 'list';
        if (action === 'create' || action === 'add') {
          const name = strFlag(parsed.flags, 'name') ?? parsed.positionals[1] ?? 'gemini-web';
          const readOnly = boolFlag(parsed.flags, 'read-only') || boolFlag(parsed.flags, 'readonly');
          const platformOperator = boolFlag(parsed.flags, 'platform-operator') || boolFlag(parsed.flags, 'operator');
          const tenantId = strFlag(parsed.flags, 'tenant');
          const created = authStore.createOAuthClient({ name, readOnly, tenantId, platformOperator });
          if (asJson) {
            console.log(JSON.stringify(created, null, 2));
          } else {
            const modeLabel = created.read_only
              ? 'READ-ONLY'
              : created.platform_operator
                ? 'FULL / PLATFORM-OPERATOR'
                : 'FULL';
            console.log(`OAuth Client Created (${modeLabel}):`);
            console.log(`  Name:          ${created.name}`);
            console.log(`  Client ID:     ${created.client_id}`);
            console.log(`  Client Secret: ${created.client_secret}`);
            console.log(`  Tenant Scope:  ${created.tenant_id ?? 'platform-wide (operator)'}`);
            console.log(`  (Save Client Secret now — only its SHA-256 hash is persisted.)`);
          }
        } else if (action === 'revoke' || action === 'remove' || action === 'rm') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('client revoke requires <client_id>');
          const ok = authStore.revokeOAuthClient(id);
          if (asJson) {
            console.log(JSON.stringify({ revoked: ok, client_id: id }, null, 2));
          } else {
            console.log(ok ? `Revoked OAuth client: ${id}` : `OAuth client not found: ${id}`);
          }
        } else {
          const list = authStore.listOAuthClients();
          if (asJson) {
            console.log(JSON.stringify(list, null, 2));
          } else if (list.length === 0) {
            console.log('No OAuth clients configured. Run `kdk client create --name gemini-web`.');
          } else {
            for (const c of list) {
              console.log(
                `  ${c.client_id.padEnd(28)} [${c.read_only ? 'READ-ONLY' : 'FULL     '}] name=${c.name} created=${c.created_at}`,
              );
            }
          }
        }
        break;
      }
      case 'tool':
      case 'tools': {
        const reg = new CustomToolRegistry(dispatcher.config.paths.customToolsDir);
        const action = parsed.positionals[0] ?? 'list';
        if (action === 'show' || action === 'get') {
          const name = parsed.positionals[1];
          if (!name) throw new Error('tool show requires <name>');
          const found = reg.getTool(name);
          if (!found) throw new Error(`Custom tool not found: ${name}`);
          if (asJson) {
            console.log(JSON.stringify(found, null, 2));
          } else {
            console.log(`Tool: ${found.name} [${found.runtime}, timeout=${found.timeout_seconds}s]`);
            console.log(`Description: ${found.description}`);
            console.log(`Script: ${found.script_path}\n`);
            console.log(found.code);
          }
        } else if (action === 'remove' || action === 'delete' || action === 'rm') {
          const name = parsed.positionals[1];
          if (!name) throw new Error('tool remove requires <name>');
          const ok = await reg.deleteTool(name);
          console.log(
            asJson
              ? JSON.stringify({ deleted: ok, name }, null, 2)
              : ok
                ? `Deleted custom tool: ${name}`
                : `Custom tool not found: ${name}`,
          );
        } else {
          const list = reg.listTools();
          if (asJson) {
            console.log(JSON.stringify(list, null, 2));
          } else if (list.length === 0) {
            console.log(`No custom local tools registered in ${reg.toolsDir}.`);
          } else {
            for (const t of list) {
              console.log(`  ${t.name.padEnd(24)} [${t.runtime.padEnd(6)}] timeout=${t.timeout_seconds}s  ${t.description}`);
            }
          }
        }
        break;
      }
      case 'assets': {
        const registry = new RunAssetRegistry(dispatcher.stateStore);
        const action = parsed.positionals[0] ?? 'list';
        let result: unknown;

        if (action === 'list') {
          const rawKind = strFlag(parsed.flags, 'kind');
          const allowedKinds = new Set<RunAssetKind>([
            'task_record', 'request', 'result', 'audit', 'metrics', 'event_records',
            'request_file', 'result_file', 'event_log', 'worker_log', 'artifact',
            'output_mirror', 'conversation',
          ]);
          if (rawKind && !allowedKinds.has(rawKind as RunAssetKind)) {
            throw new Error('Unknown asset kind: ' + rawKind);
          }
          const limitRaw = strFlag(parsed.flags, 'limit');
          const offsetRaw = strFlag(parsed.flags, 'offset');
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 250;
          const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
          if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer');
          if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('--offset must be a non-negative integer');
          result = registry.list({
            runId: strFlag(parsed.flags, 'run-id') ?? parsed.positionals[1],
            kind: rawKind as RunAssetKind | undefined,
            limit,
            offset,
          });
        } else if (action === 'duplicates') {
          const limitRaw = strFlag(parsed.flags, 'limit');
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
            throw new Error('--limit must be an integer from 1 to 500');
          }
          result = registry.auditDuplicates({
            runId: strFlag(parsed.flags, 'run-id') ?? parsed.positionals[1],
            limit,
          });
        } else if (action === 'show') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('assets show requires <asset-id>');
          result = registry.show(id);
          if (!result) throw new Error('Asset not found: ' + id);
        } else if (action === 'verify') {
          const rawKind = strFlag(parsed.flags, 'kind');
          const allowedKinds = new Set<RunAssetKind>([
            'request_file', 'result_file', 'event_log', 'worker_log', 'artifact',
            'output_mirror', 'conversation',
          ]);
          if (rawKind && !allowedKinds.has(rawKind as RunAssetKind)) {
            throw new Error('Unknown asset kind: ' + rawKind);
          }
          const limitRaw = strFlag(parsed.flags, 'limit');
          const offsetRaw = strFlag(parsed.flags, 'offset');
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 250;
          const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('--limit must be an integer from 1 to 1000');
          if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('--offset must be a non-negative integer');
          result = registry.verify({
            runId: strFlag(parsed.flags, 'run-id') ?? parsed.positionals[1],
            kind: rawKind as RunAssetKind | undefined,
            limit,
            offset,
          });
        } else {
          throw new Error('Unknown assets action: ' + action);
        }

        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else if (action === 'list') {
          const report = result as ReturnType<RunAssetRegistry['list']>;
          console.log('Run asset index');
          console.log('  Runs: ' + report.summary.runCount + ' · Assets: ' + report.summary.assetCount);
          console.log('  Files: ' + report.summary.fileCount + ' · SQLite records: ' + report.summary.virtualRecordCount);
          console.log('  Bytes: ' + report.summary.totalBytes + ' · Output mirrors: ' + report.summary.mirroredBytes);
          console.log('  Page: ' + report.items.length + ' / ' + report.total + (report.hasMore ? ' (use --offset)' : ''));
          for (const item of report.items) {
            console.log('  ' + item.kind.padEnd(15) + item.runId + '  ' + item.name + '  [' + item.state + ']  ' + (item.sizeBytes ?? '-') + ' B');
          }
        } else if (action === 'duplicates') {
          const report = result as ReturnType<RunAssetRegistry['auditDuplicates']>;
          console.log('Duplicate audit · scope: Artifact + Outputs mirror');
          console.log('  Runs: ' + report.runCount + ' · candidates: ' + report.candidateFiles
            + ' · hashed: ' + report.hashedFiles + ' · skipped by unique size: ' + report.skippedByUniqueSize);
          console.log('  Duplicate groups: ' + report.duplicateGroupsTotal + ' · duplicate files: ' + report.duplicateFileCount);
          console.log('  Gross theoretical dedup: ' + report.grossDuplicateBytes + ' B');
          console.log('  Declared mirror bytes: ' + report.declaredMirrorBytesInDuplicateGroups + ' B');
          console.log('  Independent duplicate bytes: ' + report.independentDuplicateBytes + ' B');
          console.log('  Missing: ' + report.missingFiles + ' · blocked: ' + report.blockedFiles
            + ' · hash errors: ' + report.hashErrors + ' · metadata mismatches: ' + report.metadataMismatchFiles);
          for (const group of report.groups) {
            console.log('  SHA-256 ' + group.sha256 + ' · ' + group.fileCount + ' files · '
              + group.independentDuplicateBytes + ' B independent savings');
            for (const file of group.files) {
              console.log('    ' + file.kind + ' · ' + file.runId + ' · ' + file.name + ' · ' + file.path);
            }
          }
        } else if (action === 'verify') {
          const report = result as ReturnType<RunAssetRegistry['verify']>;
          console.log('Checked: ' + report.checked + ' / ' + report.totalFiles + (report.hasMore ? ' (use --offset for next page)' : '') + ' · matched: ' + report.matched
            + ' · mismatched: ' + report.mismatched + ' · missing: ' + report.missing + ' · blocked: ' + report.blocked);
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
        break;
      }

      case 'storage':
      case 'retention': {
        const manager = new LifecycleManager({
          config: dispatcher.config,
          stateStore: dispatcher.stateStore,
          projectManager: dispatcher.projectManager,
        });
        const action = parsed.command === 'storage'
          ? 'status'
          : (parsed.positionals[0] ?? 'status');
        let result: unknown;

        if (action === 'fleet') {
          const fleet = new LifecycleFleetManager({
            config: dispatcher.config,
            stateStore: dispatcher.stateStore,
            projectManager: dispatcher.projectManager,
            nodeFederation: dispatcher.nodeFederation,
          });
          const fleetAction = parsed.positionals[1] ?? 'status';
          if (fleetAction === 'status') {
            result = await fleet.status();
          } else if (fleetAction === 'plan') {
            result = await fleet.plan();
          } else if (fleetAction === 'policy') {
            const policyAction = parsed.positionals[2] ?? 'get';
            const nodeId = parsed.positionals[3] ?? dispatcher.nodeFederation.localNodeId;
            if (policyAction === 'get') {
              result = await fleet.getPolicy(nodeId);
            } else if (policyAction === 'clear') {
              result = await fleet.clearPolicy(nodeId);
            } else if (policyAction === 'set') {
              const policy: Record<string, unknown> = {};
              const readPositiveInt = (flag: string): number | undefined => {
                const raw = strFlag(parsed.flags, flag);
                if (!raw) return undefined;
                const value = Number.parseInt(raw, 10);
                if (!Number.isSafeInteger(value) || value < 1) {
                  throw new Error('--' + flag + ' must be a positive integer');
                }
                return value;
              };
              const quarantineDays = readPositiveInt('quarantine-days');
              const workerLogDays = readPositiveInt('worker-log-days');
              const eventsDays = readPositiveInt('events-days');
              const conversationDays = readPositiveInt('conversation-days');
              const outputDays = readPositiveInt('output-days');
              if (quarantineDays !== undefined) policy['quarantine_days'] = quarantineDays;
              if (workerLogDays !== undefined) policy['worker_logs'] = { retention_days: workerLogDays };
              if (eventsDays !== undefined) policy['events'] = { retention_days: eventsDays };
              if (conversationDays !== undefined) policy['conversations'] = { retention_days: conversationDays };
              if (outputDays !== undefined) policy['outputs'] = { retention_days: outputDays };
              if (Object.keys(policy).length === 0) {
                throw new Error('retention fleet policy set requires at least one --*-days option');
              }
              result = await fleet.setPolicy(nodeId, policy);
            } else {
              throw new Error('Unknown fleet policy action: ' + policyAction);
            }
          } else {
            throw new Error('Unknown retention fleet action: ' + fleetAction);
          }

          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else if (fleetAction === 'status') {
            const report = result as Awaited<ReturnType<LifecycleFleetManager['status']>>;
            console.log('Local node: ' + report.localNodeId);
            console.log('Local runs: ' + report.local.roots.runs.files + ' files / ' + report.local.roots.runs.bytes + ' bytes');
            console.log('Local outputs: ' + report.local.roots.outputs.files + ' files / ' + report.local.roots.outputs.bytes + ' bytes');
            for (const node of report.nodes) {
              if (!node.online) {
                console.log(node.nodeId + ' [' + (node.enabled ? 'OFFLINE' : 'DISABLED') + ']: ' + (node.error ?? 'unavailable'));
              } else if (node.status && typeof node.status === 'object' && 'roots' in node.status) {
                const status = node.status as { roots: Record<string, { files?: number; bytes?: number } | undefined> };
                const runs = status.roots['runs'];
                const outputs = status.roots['outputs'];
                console.log(node.nodeId + ' [ONLINE]: runs=' + (runs?.files ?? 0) + '/' + (runs?.bytes ?? 0) +
                  'B outputs=' + (outputs?.files ?? 0) + '/' + (outputs?.bytes ?? 0) + 'B');
              } else {
                console.log(node.nodeId + ' [ONLINE]: lifecycle status unavailable');
              }
              if (node.error) console.log('  WARNING: ' + node.error);
            }
          } else if (fleetAction === 'plan') {
            const report = result as Awaited<ReturnType<LifecycleFleetManager['plan']>>;
            console.log('Local node ' + report.localNodeId + ': ' + report.local.candidateCount +
              ' cleanup candidates / ' + report.local.candidateBytes + ' bytes');
            for (const node of report.nodes) {
              if (!node.online || !node.plan || typeof node.plan !== 'object') {
                console.log(node.nodeId + ': unavailable (' + (node.error ?? 'offline') + ')');
                continue;
              }
              const plan = node.plan as { candidateCount?: number; candidateBytes?: number };
              console.log(node.nodeId + ': ' + (plan.candidateCount ?? '?') + ' cleanup candidates / ' +
                (plan.candidateBytes ?? '?') + ' bytes');
            }
          } else {
            console.log(JSON.stringify(result, null, 2));
          }
          break;
        } else if (action === 'status') {
          result = await manager.status();
        } else if (action === 'plan') {
          result = await manager.plan();
        } else if (action === 'run') {
          const apply = boolFlag(parsed.flags, 'apply');
          if (apply && boolFlag(parsed.flags, 'dry-run')) {
            throw new Error('Choose either --apply or --dry-run, not both');
          }
          result = await manager.run({ apply });
        } else if (action === 'purge') {
          const apply = boolFlag(parsed.flags, 'apply');
          result = await manager.purge({ apply });
        } else if (action === 'restore') {
          const jobId = parsed.positionals[1];
          if (!jobId) throw new Error('retention restore requires <cleanup_job_id>');
          result = await manager.restore(jobId);
        } else if (action === 'pin' || action === 'unpin') {
          const runId = parsed.positionals[1];
          if (!runId) throw new Error('retention ' + action + ' requires <run_id>');
          result = action === 'pin' ? await manager.pin(runId) : await manager.unpin(runId);
        } else {
          throw new Error('Unknown retention action: ' + action);
        }

        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else if (action === 'status') {
          const status = result as Awaited<ReturnType<LifecycleManager['status']>>;
          console.log('Lifecycle enabled: ' + status.enabled);
          console.log('Dry-run by default: ' + status.dryRunByDefault);
          for (const [kind, entry] of Object.entries(status.roots)) {
            console.log(kind + ': ' + entry.files + ' files, ' + entry.bytes + ' bytes (' + entry.path + ')');
          }
          console.log('Quarantine jobs: ' + status.quarantineJobs);
          console.log('Recovery window: ' + status.quarantineDays + ' days');
          for (const warning of status.warnings) console.log('WARNING: ' + warning);
        } else if (action === 'purge' && result && typeof result === 'object' && 'candidateCount' in result) {
          const purgePlan = result as Awaited<ReturnType<LifecycleManager['purgePlan']>>;
          console.log('Expired quarantine files: ' + purgePlan.candidateCount);
          console.log('Potential bytes to reclaim: ' + purgePlan.candidateBytes);
          console.log('Quarantine jobs still in recovery window: ' + purgePlan.waitingJobCount);
          console.log('Skipped or unverifiable entries: ' + purgePlan.skippedCount);
          for (const candidate of purgePlan.candidates.slice(0, 30)) {
            console.log(
              '  ' + candidate.jobId + ' ' + candidate.kind + ' ' +
              candidate.relativePath + ' (' + candidate.sizeBytes + ' bytes)' +
              (candidate.pendingCompletion ? ' [interrupted purge completion]' : ''),
            );
          }
          for (const warning of purgePlan.warnings) console.log('WARNING: ' + warning);
        } else if (result && typeof result === 'object' && 'candidateCount' in result) {
          const plan = result as Awaited<ReturnType<LifecycleManager['plan']>>;
          console.log('Cleanup candidates: ' + plan.candidateCount);
          console.log('Potential bytes: ' + plan.candidateBytes);
          console.log('Protected files: ' + plan.protectedCount);
          console.log('Skipped files: ' + plan.skippedCount);
          for (const candidate of plan.candidates.slice(0, 30)) {
            console.log('  ' + candidate.kind + ' ' + candidate.relativePath + ' (' + candidate.sizeBytes + ' bytes)');
          }
          for (const warning of plan.warnings) console.log('WARNING: ' + warning);
        } else if (action === 'purge' && result && typeof result === 'object' && 'purgedCount' in result) {
          const purgeResult = result as {
            purgedCount: number;
            purgedBytes: number;
            completedJobs: number;
            failures: Array<{ jobId: string; path: string; error: string }>;
          };
          console.log('Permanently purged files: ' + purgeResult.purgedCount);
          console.log('Bytes reclaimed: ' + purgeResult.purgedBytes);
          console.log('Completed quarantine jobs: ' + purgeResult.completedJobs);
          for (const failure of purgeResult.failures) {
            console.log('FAILED ' + failure.jobId + ' ' + failure.path + ': ' + failure.error);
          }
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
        break;
      }
      case 'outputs': {
        const limit = strFlag(parsed.flags, 'limit')
          ? Math.max(1, Number.parseInt(strFlag(parsed.flags, 'limit')!, 10))
          : 20;
        const collectRecent = (rootDir: string) => {
          if (!fs.existsSync(rootDir)) return [] as Array<{ path: string; mtimeMs: number; size: number }>;
          const found: Array<{ path: string; mtimeMs: number; size: number }> = [];
          const walk = (d: string) => {
            for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
              const full = path.join(d, ent.name);
              if (ent.isDirectory()) walk(full);
              else if (ent.isFile()) {
                const st = fs.statSync(full);
                found.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
              }
            }
          };
          walk(rootDir);
          return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
        };
        const outputs = collectRecent(dispatcher.config.paths.outputsDir);
        const conversations = collectRecent(dispatcher.config.paths.conversationsDir);
        if (asJson) {
          console.log(
            JSON.stringify(
              {
                user_data_dir: dispatcher.config.paths.userDataDir,
                outputs_dir: dispatcher.config.paths.outputsDir,
                conversations_dir: dispatcher.config.paths.conversationsDir,
                outputs,
                conversations,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(`User Data Directory: ${dispatcher.config.paths.userDataDir}`);
          console.log(`\nOutputs (${dispatcher.config.paths.outputsDir}):`);
          if (outputs.length === 0) console.log('  (none yet)');
          for (const f of outputs) {
            console.log(`  - ${f.path} (${f.size} bytes)`);
          }
          console.log(`\nConversations (${dispatcher.config.paths.conversationsDir}):`);
          if (conversations.length === 0) console.log('  (none yet)');
          for (const f of conversations) {
            console.log(`  - ${f.path} (${f.size} bytes)`);
          }
        }
        break;
      }
      case 'project':
      case 'projects': {
        const action = parsed.positionals[0] ?? 'list';
        if (action === 'add') {
          const id = parsed.positionals[1];
          const dirPath = strFlag(parsed.flags, 'path') ?? parsed.positionals[2];
          const nodeId = strFlag(parsed.flags, 'node');
          const expanded =
            dirPath && dirPath.trim()
              ? dirPath.trim().startsWith('~/')
                ? path.join(process.env['HOME'] ?? '', dirPath.trim().slice(2))
                : path.resolve(dirPath.trim())
              : '';
          const isLocalExistingDir =
            (!nodeId || nodeId === 'local') &&
            Boolean(expanded) &&
            fs.existsSync(expanded) &&
            fs.statSync(expanded).isDirectory();
          if (isLocalExistingDir) {
            const attached = await dispatcher.projectManager.attachProject({
              id,
              title: strFlag(parsed.flags, 'title'),
              path: dirPath!,
              description: strFlag(parsed.flags, 'description'),
              nodeId,
              allowedWorkspaces: dispatcher.config.security.allowedWorkspaces,
            });
            console.log(
              asJson
                ? JSON.stringify(attached, null, 2)
                : `Attached existing directory as project '${attached.id}' on node '${attached.node_id}':\n  ${attached.root_path}`,
            );
          } else {
            const title = strFlag(parsed.flags, 'title') ?? id ?? (dirPath ? path.basename(dirPath) : '');
            if (!title) throw new Error('project add requires <id>, --title "...", or --path <dir>');
            const created = await dispatcher.projectManager.createProject({
              id,
              title,
              description: strFlag(parsed.flags, 'description'),
              path: dirPath,
              nodeId,
              gitInit: boolFlag(parsed.flags, 'git'),
              allowedWorkspaces: dispatcher.config.security.allowedWorkspaces,
            });
            console.log(
              asJson
                ? JSON.stringify(created, null, 2)
                : `Created project '${created.id}' (${created.mode}) on node '${created.node_id}':\n  ${created.root_path}`,
            );
          }
        } else if (action === 'create' || action === 'new') {
          const id = parsed.positionals[1];
          const title = strFlag(parsed.flags, 'title') ?? id ?? '';
          if (!title) throw new Error('project create requires <id> or --title "..."');
          const created = await dispatcher.projectManager.createProject({
            id,
            title,
            description: strFlag(parsed.flags, 'description'),
            path: strFlag(parsed.flags, 'path'),
            nodeId: strFlag(parsed.flags, 'node'),
            gitInit: boolFlag(parsed.flags, 'git'),
            allowedWorkspaces: dispatcher.config.security.allowedWorkspaces,
          });
          console.log(
            asJson
              ? JSON.stringify(created, null, 2)
              : `Created project '${created.id}' (${created.mode}) on node '${created.node_id}':\n  ${created.root_path}`,
          );
        } else if (action === 'attach') {
          const id = parsed.positionals[1];
          const dirPath = strFlag(parsed.flags, 'path') ?? parsed.positionals[2] ?? '';
          if (!dirPath) throw new Error('project attach requires --path <dir>');
          const attached = await dispatcher.projectManager.attachProject({
            id,
            title: strFlag(parsed.flags, 'title'),
            path: dirPath,
            description: strFlag(parsed.flags, 'description'),
            nodeId: strFlag(parsed.flags, 'node'),
            allowedWorkspaces: dispatcher.config.security.allowedWorkspaces,
          });
          console.log(
            asJson
              ? JSON.stringify(attached, null, 2)
              : `Attached project '${attached.id}' on node '${attached.node_id}':\n  ${attached.root_path}`,
          );
        } else if (action === 'show' || action === 'get') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('project show requires <id>');
          const found = dispatcher.projectManager.getProject(id);
          if (!found) throw new Error(`Project not found: ${id}`);
          if (asJson) {
            console.log(JSON.stringify(found, null, 2));
          } else {
            console.log(`Project: ${found.title} (${found.id}) [${found.mode}${found.archived ? ', archived' : ''}]`);
            console.log(`  Node:      ${found.node_id}`);
            console.log(`  Directory: ${found.root_path} (${found.exists_locally ? 'local OK' : 'remote/missing'})`);
            console.log(`  Active:    ${found.last_active_at}`);
            if (found.context_markdown) {
              console.log('\n' + found.context_markdown);
            }
          }
        } else if (action === 'promote') {
          const runId = parsed.positionals[1];
          if (!runId) throw new Error('project promote requires <run_id>');
          const res = await dispatcher.projectManager.promoteRunToProject({
            runId,
            projectId: strFlag(parsed.flags, 'project') ?? strFlag(parsed.flags, 'id'),
            title: strFlag(parsed.flags, 'title'),
            path: strFlag(parsed.flags, 'path'),
            stateStore: dispatcher.stateStore,
            allowedWorkspaces: dispatcher.config.security.allowedWorkspaces,
          });
          console.log(
            asJson
              ? JSON.stringify(res, null, 2)
              : `Promoted ${runId} into project '${res.project.id}' (${res.project.root_path}) · ${res.output_files.length} file(s) copied.`,
          );
        } else if (action === 'edit' || action === 'update') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('project edit requires <id>');
          const updated = await dispatcher.projectManager.updateProject(id, {
            title: strFlag(parsed.flags, 'title'),
            description: strFlag(parsed.flags, 'description'),
          });
          console.log(
            asJson
              ? JSON.stringify(updated, null, 2)
              : `Updated project '${updated.id}' (${updated.title}).`,
          );
        } else if (action === 'archive') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('project archive requires <id>');
          const res = await dispatcher.projectManager.archiveProject(id, true);
          console.log(asJson ? JSON.stringify(res, null, 2) : `Archived project '${res.id}'.`);
        } else if (action === 'unarchive' || action === 'restore') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('project unarchive requires <id>');
          const res = await dispatcher.projectManager.archiveProject(id, false);
          console.log(asJson ? JSON.stringify(res, null, 2) : `Restored project '${res.id}'.`);
        } else if (action === 'remove' || action === 'delete' || action === 'rm') {
          const id = parsed.positionals[1];
          if (!id) throw new Error('project remove requires <id>');
          const res = await dispatcher.projectManager.deleteProject(id, {
            deleteFiles: boolFlag(parsed.flags, 'delete-files'),
          });
          console.log(
            asJson
              ? JSON.stringify(res, null, 2)
              : res.deleted
                ? `Removed project '${id}'${res.files_removed ? ' (and deleted managed files)' : ''}.`
                : `Project not found: ${id}`,
          );
        } else {
          const list = dispatcher.projectManager.listProjects({
            includeArchived: boolFlag(parsed.flags, 'all'),
            nodeId: strFlag(parsed.flags, 'node'),
          });
          if (asJson) {
            console.log(
              JSON.stringify(
                { projects_dir: dispatcher.projectManager.projectsDir, projects: list },
                null,
                2,
              ),
            );
          } else if (list.length === 0) {
            console.log(
              `No projects registered yet (default managed dir: ${dispatcher.projectManager.projectsDir}).\nRun \`kdk project create <id> --title "My Project"\` or \`kdk project attach <id> --path /path/to/dir\`.`,
            );
          } else {
            for (const p of list) {
              console.log(
                `  ${p.id.padEnd(22)} [${p.mode.padEnd(8)}] node=${p.node_id.padEnd(12)} ${p.root_path}  (${p.title})`,
              );
            }
          }
        }
        break;
      }
      case 'dispatch':
        await cmdDispatch(dispatcher, parsed.flags);
        break;
      case 'tasks':
        cmdTasks(dispatcher, parsed.flags);
        break;
      case 'logs':
        await cmdLogs(dispatcher, parsed.positionals[0], parsed.flags);
        break;
      case 'cancel': {
        const runId = parsed.positionals[0];
        if (!runId) throw new Error('cancel requires <run_id>');
        const res = await dispatcher.cancelTask(runId);
        if (!res) throw new Error(`Task not found: ${runId}`);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'diff': {
        const runId = parsed.positionals[0];
        if (!runId) throw new Error('diff requires <run_id>');
        const preview = await dispatcher.getPatchPreview(runId);
        if (asJson) {
          console.log(JSON.stringify(preview, null, 2));
        } else {
          console.log(
            `Run: ${preview.run_id} | Role: ${preview.role} | Status: ${preview.status} | Approval: ${preview.approval_status ?? 'n/a'}`,
          );
          console.log(`Changed files (${preview.changed_files.length}): ${preview.changed_files.join(', ') || '(none)'}`);
          console.log('');
          console.log(preview.patch_diff || '(empty diff)');
        }
        break;
      }
      case 'review-patch': {
        const runId = parsed.positionals[0];
        if (!runId) throw new Error('review-patch requires <run_id>');
        await dispatcher.init();
        const review = await dispatcher.requestReviewForWriter(runId);
        console.log(JSON.stringify(review, null, 2));
        break;
      }
      case 'approve': {
        const runId = parsed.positionals[0];
        if (!runId) throw new Error('approve requires <run_id>');
        const res = await dispatcher.approveAndMerge(runId, {
          note: strFlag(parsed.flags, 'note'),
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'reject': {
        const runId = parsed.positionals[0];
        if (!runId) throw new Error('reject requires <run_id>');
        const res = await dispatcher.rejectPatch(runId, {
          note: strFlag(parsed.flags, 'note'),
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'benchmark':
        await cmdBenchmark(dispatcher, parsed.flags, asJson);
        break;
      case 'install': {
        const targetRaw = parsed.positionals[0] as InstallTarget | undefined;
        if (!targetRaw || !SUPPORTED_INSTALL_TARGETS.includes(targetRaw)) {
          throw new Error(
            `install requires <target> in [${SUPPORTED_INSTALL_TARGETS.join(' | ')}]`,
          );
        }
        const res = await installClientIntegration({
          target: targetRaw,
          config: dispatcher.config,
          dryRun: boolFlag(parsed.flags, 'dry-run'),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(res.summary);
          for (const f of res.filesWritten) {
            console.log(`  - ${f}`);
          }
        }
        break;
      }
      case 'uninstall': {
        const targetRaw = parsed.positionals[0] as InstallTarget | undefined;
        if (!targetRaw || !SUPPORTED_INSTALL_TARGETS.includes(targetRaw)) {
          throw new Error(
            `uninstall requires <target> in [${SUPPORTED_INSTALL_TARGETS.join(' | ')}]`,
          );
        }
        const res = await uninstallClientIntegration({ target: targetRaw });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(res.summary);
        }
        break;
      }
      case 'antigravity-config':
        cmdAntigravityConfig(dispatcher);
        break;
      default:
        console.error(`Unknown command: ${parsed.command}\n`);
        printHelp(true);
        process.exitCode = 1;
    }
  } finally {
    dispatcher.shutdown();
  }
}

function loadWorkflowDefinitionFile(filePath: string): unknown {
  const raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  if (filePath.endsWith('.json')) return JSON.parse(raw);
  return parseYaml(raw);
}

async function cmdWorkflow(
  dispatcher: KestrelDockDispatcher,
  positionals: string[],
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const sub = positionals[0] ?? 'list';
  switch (sub) {
    case 'list': {
      const workflows = dispatcher.listWorkflowCatalog();
      if (asJson) {
        console.log(JSON.stringify({ workflows }, null, 2));
      } else if (workflows.length === 0) {
        console.log('No workflows registered in catalog.');
      } else {
        for (const wf of workflows) {
          console.log(`${wf.workflowId}  active=${wf.activeVersion ?? '-'}  latest=${wf.latestVersion}  versions=${wf.versionsCount}  owner=${wf.owner}`);
        }
      }
      return;
    }
    case 'validate': {
      const file = positionals[1];
      if (!file) throw new Error('workflow validate requires <file.yaml|file.json>');
      const def = loadWorkflowDefinitionFile(file);
      const res = await dispatcher.validateWorkflowDefinition(def, {
        resolvePlacement: boolFlag(flags, 'resolve-placement'),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.validation.ok || (res.placement && !res.placement.ok)) {
        process.exitCode = 1;
      }
      return;
    }
    case 'draft': {
      const file = positionals[1];
      const version = positionals[2];
      if (!file || !version) throw new Error('workflow draft requires <file> <semver>');
      const def = loadWorkflowDefinitionFile(file);
      const rec = dispatcher.createWorkflowDraft(def, version, { actor: 'cli' });
      console.log(JSON.stringify({ version: rec }, null, 2));
      return;
    }
    case 'publish': {
      const workflowId = positionals[1];
      const version = positionals[2];
      if (!workflowId || !version) throw new Error('workflow publish requires <workflowId> <version>');
      const existing = dispatcher.getWorkflowVersion(workflowId, version);
      if (existing?.state === 'draft') {
        dispatcher.validateWorkflowVersion(workflowId, version, { actor: 'cli' });
      }
      const res = dispatcher.publishWorkflowVersion(workflowId, version, {
        allowBreakingUpgrade: boolFlag(flags, 'allow-breaking'),
        actor: 'cli',
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'deprecate': {
      const workflowId = positionals[1];
      const version = positionals[2];
      const reason = strFlag(flags, 'reason') ?? '';
      if (!workflowId || !version || !reason) {
        throw new Error('workflow deprecate requires <workflowId> <version> --reason "..."');
      }
      const rec = dispatcher.deprecateWorkflowVersion(workflowId, version, reason, { actor: 'cli' });
      console.log(JSON.stringify({ version: rec }, null, 2));
      return;
    }
    case 'rollback': {
      const workflowId = positionals[1];
      const version = positionals[2];
      const reason = strFlag(flags, 'reason') ?? '';
      if (!workflowId || !version || !reason) {
        throw new Error('workflow rollback requires <workflowId> <version> --reason "..."');
      }
      const rec = dispatcher.rollbackWorkflowVersion(workflowId, version, reason, { actor: 'cli' });
      console.log(JSON.stringify({ version: rec }, null, 2));
      return;
    }
    case 'run': {
      const workflowId = positionals[1];
      if (!workflowId) throw new Error('workflow run requires <workflowId>');
      const version = strFlag(flags, 'version');
      const inputsArg = strFlag(flags, 'inputs');
      let inputs: Record<string, unknown> = {};
      if (inputsArg) {
        const raw = fs.existsSync(inputsArg) ? fs.readFileSync(inputsArg, 'utf8') : inputsArg;
        const parsed = inputsArg.endsWith('.yaml') || inputsArg.endsWith('.yml') ? parseYaml(raw) : JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          inputs = parsed as Record<string, unknown>;
        }
      }
      const waitSec = strFlag(flags, 'wait') ? Number(strFlag(flags, 'wait')) : 0;
      const started = await dispatcher.startWorkflowRun(workflowId, { version, inputs });
      const run = waitSec > 0 ? (await dispatcher.waitForWorkflowRun(started.runId, waitSec)) ?? started : started;
      console.log(JSON.stringify({ run }, null, 2));
      return;
    }
    case 'inspect': {
      const runId = positionals[1];
      if (!runId) throw new Error('workflow inspect requires <runId>');
      const run = dispatcher.getWorkflowRun(runId);
      if (!run) throw new Error(`Workflow run not found: ${runId}`);
      const events = dispatcher.getWorkflowRunEvents(runId, 100, 0)?.events ?? [];
      const artifacts = dispatcher.listWorkflowRunArtifacts(runId);
      console.log(JSON.stringify({ run, events, artifacts }, null, 2));
      return;
    }
    case 'approvals': {
      const workflowId = strFlag(flags, 'workflow-id');
      const limit = strFlag(flags, 'limit') ? Number(strFlag(flags, 'limit')) : 50;
      const approvals = dispatcher.listPendingWorkflowApprovals({ workflowId, limit });
      console.log(JSON.stringify({ approvals }, null, 2));
      return;
    }
    case 'approval-context': {
      const runId = positionals[1];
      const stageId = positionals[2];
      if (!runId) throw new Error('workflow approval-context requires <runId> [stageId]');
      const approval = dispatcher.getWorkflowApprovalContext(runId, stageId);
      if (!approval) throw new Error(`Approval context not found for ${runId}${stageId ? `/${stageId}` : ''}`);
      console.log(JSON.stringify({ approval }, null, 2));
      return;
    }
    case 'approve': {
      const runId = positionals[1];
      const stageId = positionals[2];
      if (!runId || !stageId) throw new Error('workflow approve requires <runId> <stageId>');
      const status = boolFlag(flags, 'reject') ? 'rejected' : 'approved';
      const approverId = strFlag(flags, 'approver') ?? 'cli_operator';
      const note = strFlag(flags, 'note');
      const decisionsRaw = strFlag(flags, 'decisions');
      const redoRaw = strFlag(flags, 'redo-stages');
      const overridesRaw = strFlag(flags, 'input-overrides');
      const decisions = decisionsRaw ? (JSON.parse(decisionsRaw) as Record<string, unknown>) : undefined;
      const redoStages = redoRaw ? redoRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const inputOverrides = overridesRaw ? (JSON.parse(overridesRaw) as Record<string, unknown>) : undefined;
      const run = dispatcher.approveWorkflowStage(runId, stageId, {
        status,
        approverId,
        note,
        decisions,
        redoStages,
        inputOverrides,
      });
      console.log(JSON.stringify({ run }, null, 2));
      return;
    }
    case 'export': {
      const workflowId = positionals[1];
      if (!workflowId) throw new Error('workflow export requires <workflowId> [--version <ver>] [--out <file.kdkwf.json>] [--no-sanitize]');
      const version = strFlag(flags, 'version');
      const outPath = strFlag(flags, 'out');
      const sanitizeOff = boolFlag(flags, 'no-sanitize');
      const built = dispatcher.exportWorkflowBundle(workflowId, version, {
        sanitize: { stripNodePins: !sanitizeOff, stripLocalPaths: !sanitizeOff, blockOnSecrets: true },
      });
      if (!built.ok || !built.bundle) {
        console.log(JSON.stringify(built, null, 2));
        process.exitCode = 1;
        return;
      }
      if (outPath) {
        fs.writeFileSync(outPath, JSON.stringify(built.bundle, null, 2), 'utf8');
        console.log(JSON.stringify({ ok: true, output: outPath, bundleDigest: built.bundle.manifest.integrity.bundleDigest, sanitizeReport: built.sanitizeReport }, null, 2));
      } else {
        console.log(JSON.stringify(built.bundle, null, 2));
      }
      return;
    }
    case 'inspect-bundle': {
      const file = positionals[1];
      if (!file) throw new Error('workflow inspect-bundle requires <bundle.kdkwf.json>');
      const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
      const inspected = await dispatcher.inspectWorkflowBundle(bundle, { resolvePlacement: true });
      console.log(JSON.stringify(inspected, null, 2));
      if (!inspected.ok) process.exitCode = 1;
      return;
    }
    case 'install': {
      const file = positionals[1];
      if (!file) throw new Error('workflow install requires <bundle.kdkwf.json> [--dry-run] [--conflict rename_id|bump_version|skip] [--overwrite-tools] [--sync-nodes all_online|node1,node2]');
      const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
      const syncNodesRaw = strFlag(flags, 'sync-nodes');
      const syncToNodes =
        syncNodesRaw === 'all_online'
          ? ('all_online' as const)
          : syncNodesRaw
            ? syncNodesRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;
      const res = await dispatcher.installWorkflowBundle(bundle, {
        dryRun: boolFlag(flags, 'dry-run'),
        installTools: !boolFlag(flags, 'no-tools'),
        overwriteTools: boolFlag(flags, 'overwrite-tools'),
        conflictPolicy: (strFlag(flags, 'conflict') ?? 'fail') as 'fail' | 'rename_id' | 'bump_version' | 'skip',
        ...(syncToNodes ? { syncToNodes } : {}),
        actor: 'cli_operator',
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case 'uninstall': {
      const workflowId = positionals[1];
      const version = positionals[2] ?? strFlag(flags, 'version');
      if (!workflowId || !version) throw new Error('workflow uninstall requires <workflowId> <version> [--purge-tools]');
      const res = await dispatcher.uninstallWorkflowBundle(workflowId, version, {
        purgeTools: boolFlag(flags, 'purge-tools'),
        actor: 'cli_operator',
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'fleet-readiness': {
      const workflowId = positionals[1];
      const version = positionals[2] ?? strFlag(flags, 'version');
      if (!workflowId) throw new Error('workflow fleet-readiness requires <workflowId> [version]');
      const report = await dispatcher.getWorkflowFleetReadiness(workflowId, { version });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case 'sync-tools': {
      const workflowId = positionals[1];
      if (!workflowId) throw new Error('workflow sync-tools requires <workflowId> [--version <v>] [--nodes n1,n2] [--tools t1,t2] [--dry-run] [--no-overwrite]');
      const nodesRaw = strFlag(flags, 'nodes');
      const toolsRaw = strFlag(flags, 'tools');
      const res = await dispatcher.syncWorkflowToolsToNodes(workflowId, {
        version: strFlag(flags, 'version'),
        targetNodes: nodesRaw ? nodesRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        toolNames: toolsRaw ? toolsRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        overwrite: !boolFlag(flags, 'no-overwrite'),
        dryRun: boolFlag(flags, 'dry-run'),
        refreshCapabilities: !boolFlag(flags, 'no-refresh'),
        actor: 'cli_operator',
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case 'pull-tool': {
      const sourceNodeId = positionals[1];
      const toolName = positionals[2];
      if (!sourceNodeId || !toolName) {
        throw new Error('workflow pull-tool requires <sourceNodeId> <toolName> [--dry-run] [--no-overwrite] [--workflow <wfId>] [--base-version <v>] [--next-version <v>] [--publish]');
      }
      const attachWfId = strFlag(flags, 'workflow');
      const res = await dispatcher.pullCustomToolFromNode({
        sourceNodeId,
        toolName,
        overwriteLocal: !boolFlag(flags, 'no-overwrite'),
        dryRun: boolFlag(flags, 'dry-run'),
        ...(attachWfId
          ? {
              attachToWorkflow: {
                workflowId: attachWfId,
                baseVersion: strFlag(flags, 'base-version'),
                nextVersion: strFlag(flags, 'next-version'),
                pinSha256: !boolFlag(flags, 'no-pin-sha256'),
                publish: boolFlag(flags, 'publish'),
                allowBreakingUpgrade: boolFlag(flags, 'allow-breaking'),
              },
            }
          : {}),
        actor: 'cli_operator',
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(`Unknown workflow subcommand '${sub}' (expected list|validate|draft|publish|deprecate|rollback|run|inspect|approvals|approval-context|approve|export|inspect-bundle|install|uninstall|fleet-readiness|sync-tools|pull-tool)`);
  }
}

main().catch((err) => {
  process.stderr.write(`[kestreldock] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
