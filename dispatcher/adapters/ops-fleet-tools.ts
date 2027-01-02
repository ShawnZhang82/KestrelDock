import { z } from 'zod';
import { PolicyViolationError } from '../core/policy.js';
import { OPS_ACTION_KINDS, type OpsToolRuntime } from '../core/ops-types.js';
import type { DeterministicToolRunResult } from './tool-worker.js';

/**
 * Deterministic fleet-ops tools for `tool_worker` (P44 Task 9). Every tool
 * validates its `tool_args` with a strict zod schema, delegates the actual
 * work to the per-task `OpsToolRuntime` (local-direct or Hub-client), and
 * wraps the payload in the shared `DeterministicToolRunResult` envelope with
 * `artifacts: []` (no filesystem artifacts are produced).
 */

const STEP_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const MemoryCursorsSchema = z.record(z.string(), z.unknown());

const FleetSnapshotArgsSchema = z
  .object({ refresh: z.boolean().optional() })
  .strict();

const PreflightArgsSchema = z
  .object({
    refresh: z.boolean().optional(),
    _memory: z.object({ cursors: MemoryCursorsSchema.optional() }).passthrough().optional(),
  })
  .passthrough();

const NodeDiagnosticsArgsSchema = z
  .object({ node_id: z.string().min(1).max(64) })
  .strict();

const ReleaseDryRunArgsSchema = z
  .object({
    // Empty string means "latest release" (normalized away before the runtime call);
    // inputSchema defaults therefore may legally carry `default: ''`.
    target_tag: z.string().max(128).optional(),
    target_nodes: z.array(z.string().min(1).max(64)).max(100).optional(),
    // Determines which node set the phase1 approval authorizes for phase2:
    // 'after_canary' → remaining_node_ids, otherwise just the canary list.
    promote_remaining: z.enum(['manual', 'after_canary']).optional(),
  })
  .strict();

const SuggestActionArgsSchema = z
  .object({
    requested_action: z.enum(['auto_suggest', 'diagnose_only', 'restart_managed_node_service']).default('auto_suggest'),
    node_id: z.string().min(1).max(64),
    online: z.boolean(),
    managed: z.boolean(),
    purpose: z.string().max(128).nullable().optional(),
    deploy_enabled: z.boolean(),
    offline_seconds: z.number().min(0).default(0),
    consecutive_probe_failures: z.number().int().min(0).default(0),
  })
  .strict();

const PolicyEvaluateArgsSchema = z
  .object({
    action_kind: z.string().min(1).max(64),
    target_node_id: z.string().min(1).max(64).nullable().optional(),
    params: z.record(z.string(), z.unknown()).nullable().optional(),
    preview: z
      .object({
        items: z.number().int().min(0).optional(),
        bytes: z.number().min(0).optional(),
      })
      .nullable()
      .optional(),
  })
  .strict();

const RemediateArgsSchema = z
  .object({
    action_kind: z.enum(OPS_ACTION_KINDS),
    step_key: z.string().regex(STEP_KEY_RE),
    target_node_id: z.string().min(1).max(64).nullable().optional(),
    params: z.record(z.string(), z.unknown()).nullable().optional(),
    approval_node_id: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();

const HostShellArgsSchema = z
  .object({
    mode: z.enum(['inspect', 'apply']),
    target_node: z.string().trim().min(1).max(64),
    channel: z.enum(['agent', 'ssh', 'auto']).default('auto'),
    command: z.string().trim().min(1).max(4000),
    verify_command: z.string().max(4000).nullable().optional(),
    reason: z.string().trim().min(1).max(300),
    timeout_seconds: z.number().int().min(5).max(300).optional(),
    approval_node_id: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();

export const OPS_FLEET_DETERMINISTIC_TOOLS: ReadonlySet<string> = new Set([
  'ops_fleet_snapshot',
  'ops_fleet_preflight',
  'ops_node_diagnostics',
  'ops_hub_cache_audit',
  'ops_hygiene_preflight',
  'ops_hygiene_plan',
  'ops_release_dry_run',
  'ops_suggest_action',
  'ops_policy_evaluate',
  'ops_remediate',
  'ops_host_shell',
]);

function parseArgs<T>(schema: z.ZodType<T>, toolName: string, toolArgs: Record<string, unknown>): T {
  const result = schema.safeParse(toolArgs);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
      .slice(0, 400);
    throw new Error(`Invalid tool_args for ${toolName}: ${detail}`);
  }
  return result.data;
}

function normalizeNullable<T extends string | Record<string, unknown>>(value: T | null | undefined): T | undefined {
  return value === null || value === undefined ? undefined : value;
}

function okResult(toolName: string, stats: Record<string, unknown>, summary?: string): DeterministicToolRunResult {
  const resolvedSummary =
    summary ??
    (typeof stats['summary_text'] === 'string' && stats['summary_text'].trim()
      ? (stats['summary_text'] as string)
      : `${toolName} completed`);
  return {
    tool: toolName,
    ok: true,
    summary: resolvedSummary.slice(0, 500),
    contextMarkdown:
      `# ${toolName}\n\n` +
      '```json\n' +
      JSON.stringify(stats, null, 2).slice(0, 8000) +
      '\n```',
    stats,
    artifacts: [],
  };
}

export async function runOpsFleetDeterministicTool(
  toolName: string,
  toolArgs: Record<string, unknown>,
  opts: { opsRuntime?: OpsToolRuntime },
): Promise<DeterministicToolRunResult> {
  if (!opts.opsRuntime) {
    throw new PolicyViolationError(
      'ops_runtime_unavailable',
      `Ops runtime unavailable; refusing to run '${toolName}'`,
      [toolName],
    );
  }
  const runtime = opts.opsRuntime;

  switch (toolName) {
    case 'ops_fleet_snapshot': {
      const args = parseArgs(FleetSnapshotArgsSchema, toolName, toolArgs);
      const stats = await runtime.getFleetSnapshot({ refresh: args.refresh === true });
      return okResult(
        toolName,
        stats,
        `Fleet snapshot: ${(stats['counts'] as Record<string, unknown> | undefined)?.['total'] ?? '?'} node(s), ` +
          `${(stats['counts'] as Record<string, unknown> | undefined)?.['offline'] ?? '?'} offline`,
      );
    }

    case 'ops_fleet_preflight': {
      parseArgs(PreflightArgsSchema, toolName, toolArgs);
      const { summary, stats } = await runtime.runFleetPreflight(toolArgs);
      return okResult(toolName, stats, summary);
    }

    case 'ops_node_diagnostics': {
      const args = parseArgs(NodeDiagnosticsArgsSchema, toolName, toolArgs);
      const stats = await runtime.getNodeDiagnostics({ node_id: args.node_id });
      return okResult(
        toolName,
        stats,
        `Node ${args.node_id}: ${stats['online'] === true ? 'online' : 'OFFLINE'}` +
          (typeof stats['version'] === 'string' ? ` (v${stats['version']})` : ''),
      );
    }

    case 'ops_hub_cache_audit': {
      parseArgs(z.object({}).strict(), toolName, toolArgs);
      const stats = await runtime.auditHubCache();
      return okResult(
        toolName,
        stats,
        `Hub cache audit: ${stats['cache_healthy'] === true ? 'healthy' : 'attention required'}`,
      );
    }

    case 'ops_hygiene_preflight': {
      parseArgs(PreflightArgsSchema, toolName, toolArgs);
      const { summary, stats } = await runtime.runHygienePreflight(toolArgs);
      return okResult(toolName, stats, summary);
    }

    case 'ops_hygiene_plan': {
      parseArgs(z.object({}).strict(), toolName, toolArgs);
      const stats = await runtime.planLocalHygiene();
      return okResult(toolName, stats);
    }

    case 'ops_release_dry_run': {
      const args = parseArgs(ReleaseDryRunArgsSchema, toolName, toolArgs);
      const params: Record<string, unknown> = {};
      if (args.target_tag) params['target_tag'] = args.target_tag;
      if (args.target_nodes) params['target_nodes'] = args.target_nodes;
      if (args.promote_remaining) params['promote_remaining'] = args.promote_remaining;
      const stats = await runtime.getReleaseDryRun(params);
      return okResult(
        toolName,
        stats,
        typeof stats['plan_summary'] === 'string' ? stats['plan_summary'] : undefined,
      );
    }

    case 'ops_suggest_action': {
      const args = parseArgs(SuggestActionArgsSchema, toolName, toolArgs);
      const suggestion = await runtime.suggestAction(args);
      return okResult(
        toolName,
        suggestion,
        suggestion.action_kind === 'none'
          ? 'No remediation action suggested'
          : `Suggested action: ${suggestion.action_kind}`,
      );
    }

    case 'ops_policy_evaluate': {
      const args = parseArgs(PolicyEvaluateArgsSchema, toolName, toolArgs);
      const preview = await runtime.evaluatePolicy({
        action_kind: args.action_kind,
        target_node_id: normalizeNullable(args.target_node_id),
        params: normalizeNullable(args.params),
        ...(args.preview ? { preview: args.preview } : {}),
      });
      return okResult(
        toolName,
        preview as unknown as Record<string, unknown>,
        `Policy decision: ${preview.decision}` +
          (preview.reasons.length > 0 ? ` (${preview.reasons.join(', ')})` : ''),
      );
    }

    case 'ops_remediate': {
      const args = parseArgs(RemediateArgsSchema, toolName, toolArgs);
      const stats = await runtime.executeRemediate({
        action_kind: args.action_kind,
        step_key: args.step_key,
        target_node_id: normalizeNullable(args.target_node_id),
        params: normalizeNullable(args.params),
        approval_node_id: normalizeNullable(args.approval_node_id),
      });
      const summary = stats['advisory_only'] === true && typeof stats['summary'] === 'string'
        ? String(stats['summary'])
        : `Executed ${args.action_kind}: ${stats['verified'] === true ? 'verified' : 'unverified'}` +
          (typeof stats['ledger_id'] === 'string' ? ` (ledger ${stats['ledger_id']})` : '');
      return okResult(toolName, stats, summary);
    }

    case 'ops_host_shell': {
      const args = parseArgs(HostShellArgsSchema, toolName, toolArgs);
      if (!runtime.executeHostShell) {
        throw new PolicyViolationError(
          'ops_host_shell_unavailable',
          'Ops host shell runtime is unavailable on this node',
        );
      }
      const stats = await runtime.executeHostShell({
        mode: args.mode,
        target_node: args.target_node,
        channel: args.channel,
        command: args.command,
        verify_command: normalizeNullable(args.verify_command),
        reason: args.reason,
        timeout_seconds: args.timeout_seconds,
        approval_node_id: normalizeNullable(args.approval_node_id),
      });
      const summary =
        typeof stats['summary_text'] === 'string' && stats['summary_text'].trim()
          ? String(stats['summary_text'])
          : `ops_host_shell(${args.mode}) on ${args.target_node}: exit_code=${String(stats['exit_code'] ?? 'unknown')}`;
      if (args.mode === 'apply' && (stats['ok'] !== true || stats['verified'] === false)) {
        const stderrPreview = String(
          stats['verify_stderr'] || stats['stderr'] || stats['verify_stdout'] || stats['stdout'] || '',
        )
          .trim()
          .slice(0, 600);
        const detail = stderrPreview ? ` — ${stderrPreview}` : '';
        throw new Error(
          `ops_host_shell(apply) failed on '${args.target_node}' ` +
            `(exit_code=${String(stats['exit_code'] ?? 'null')}, verified=${String(stats['verified'] ?? false)}): ` +
            `${summary}${detail}`,
        );
      }
      return okResult(toolName, stats, summary);
    }

    default:
      throw new Error(`Unknown ops fleet tool '${toolName}'`);
  }
}

/**
 * Representative `stats` shapes for every ops deterministic tool. Task 12
 * resolves workflow node input mappings (`$node.<id>.stats.<path>`) against
 * these samples; each top-level key is guaranteed present in real tool output
 * (see tests/integration/ops-tool-worker-tools.test.ts).
 */
export const OPS_TOOL_STATS_SAMPLE: Record<string, Record<string, unknown>> = {
  ops_fleet_snapshot: {
    scope: 'hub_fleet',
    view: 'local_direct',
    hub_node_id: 'kdk-hub',
    hub_version: '0.9.9',
    hub_healthy: true,
    checked_at: '2026-12-28T08:00:00.000Z',
    counts: {
      total: 4,
      online: 3,
      offline: 1,
      upgrade_eligible: 2,
      version_mismatch_count: 1,
      newly_offline_managed_count: 1,
    },
    first_offender_node_id: 'gcp-us',
    suggested_remediation: {
      action_kind: 'restart_managed_node_service',
      target_node_id: 'gcp-us',
      params: { offline_seconds: 300, consecutive_probe_failures: 3 },
    },
    nodes: [],
    offline_node_ids: ['gcp-us'],
    version_mismatches: ['vps1'],
    fleet_signature: 'gcp-us:0:0.9.8:0|kdk-hub:1:0.9.9:0|mac-m5:1:0.9.9:0|vps1:1:0.9.9:1',
  },
  ops_fleet_preflight: {
    should_wake: true,
    payload: {
      offline_node_ids: ['gcp-us'],
      version_mismatches: [],
      newly_offline_managed_count: 1,
      hub_unreachable: false,
      first_offender_node_id: 'gcp-us',
    },
    cursor_updates: {
      fleet_signature: 'gcp-us:0:0.9.8:0|kdk-hub:1:0.9.9:0|mac-m5:1:0.9.9:0|vps1:1:0.9.9:1',
      node_failures: { 'gcp-us': { count: 3, since_ms: 1735000000000 } },
    },
  },
  ops_node_diagnostics: {
    node_id: 'gcp-us',
    online: false,
    version: '0.9.8',
    git_commit: 'a'.repeat(40),
    pressure_level: 'normal',
    latency_ms: 25,
    circuit_state: 'open',
    managed: true,
    purpose: 'production',
    deploy_enabled: true,
    offline_seconds: 300,
    consecutive_probe_failures: 3,
    worker_health_summary: null,
    resource_summary: null,
    error: 'probe timeout',
    source_scope: 'hub_federation_probe',
  },
  ops_hub_cache_audit: {
    hub_node_id: 'kdk-hub',
    latest_tag: 'v0.9.9',
    release_check_error: null,
    cached_tags: ['v0.9.9'],
    archive_count: 1,
    invalid_archives: [],
    missing_for_latest: false,
    cache_healthy: true,
    all_cached_valid: true,
    cache_repairable: false,
    summary_detail: '1 cached tag(s), 1 archive(s), 0 invalid; latest=v0.9.9',
  },
  ops_hygiene_preflight: {
    should_wake: true,
    payload: {
      temp_items: 3,
      temp_bytes: 3 * 1024 ** 3,
      retention_items: 2,
      retention_bytes: 4096,
      last_cleanup_at: '2026-12-26T08:00:00.000Z',
      stale_hours: 48,
    },
    cursor_updates: {},
  },
  ops_hygiene_plan: {
    temp_items: 3,
    temp_bytes: 3 * 1024 ** 3,
    temp_preview: { items: 3, bytes: 3 * 1024 ** 3 },
    temp_apply_params: { max_items: 30, max_bytes: 5 * 1024 ** 3 },
    retention_items: 2,
    retention_bytes: 4096,
    retention_preview: { items: 2, bytes: 4096 },
    retention_apply_params: { max_bytes: 5 * 1024 ** 3 },
    summary_text:
      'Hygiene plan: 3 temp item(s) (3221225472 bytes) eligible for quarantine; 2 retention candidate(s) (4096 bytes).',
  },
  ops_release_dry_run: {
    plan_ok: true,
    target_tag_resolved: 'v0.9.9',
    canary_node_id: 'gcp-us',
    canary_list: ['gcp-us'],
    remaining_node_ids: ['vps1'],
    remaining_count: 1,
    phase1_approval_target_nodes: ['gcp-us'],
    eligible_count: 2,
    plan_summary: 'Release v0.9.9: 2 eligible node(s), canary gcp-us, 1 remaining',
    skipped_summary: 'none',
    phase1_release_params: { scope: 'all', target_tag: 'v0.9.9', target_nodes: ['gcp-us'] },
    remaining_release_params: { scope: 'nodes', target_tag: 'v0.9.9', target_nodes: ['vps1'] },
  },
  ops_suggest_action: {
    action_kind: 'restart_managed_node_service',
    params: { offline_seconds: 300, consecutive_probe_failures: 3 },
    reasons: ['node gcp-us is offline (managed, deployable, non-dev)'],
  },
  ops_policy_evaluate: {
    decision: 'require_approval',
    reasons: ['circuit_open'],
    circuit_open_until: null,
    effective_limits: {},
    empty: false,
  },
  ops_remediate: {
    executed: true,
    action_kind: 'restart_managed_node_service',
    decision: 'auto',
    verified: true,
    result: { restart_ok: true, post_probe_online: true },
    verification: { post_probe_online: true, approver: null, verified: true },
    ledger_id: 'led-sample-1',
  },
  ops_host_shell: {
    ok: true,
    mode: 'inspect',
    target_node: 'tokyo-vps',
    channel: 'ssh',
    run_id: 'ssh:tokyo-vps:1',
    exit_code: 0,
    stdout: 'active\n',
    stderr: '',
    timed_out: false,
    verified: true,
    approver_id: 'operator',
    summary_text: 'SSH command exited with code 0 on tokyo-vps.',
  },
};
