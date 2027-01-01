/**
 * Shared types for fleet-ops autonomy (P44): action kinds, decisions, and the
 * pure preview/summary shapes exchanged between the ops brain and the UI.
 * Pure types/constants only — no runtime dependencies.
 */

export const OPS_ACTION_KINDS = [
  'hygiene_temp_cleanup',
  'retention_quarantine_apply',
  'restart_managed_node_service',
  'hub_cache_warm',
  'set_role_concurrency_limit',
  'release_rollout',
  'hub_service_restart',
] as const;

export type OpsActionKind = (typeof OPS_ACTION_KINDS)[number];

export type OpsAutonomyDecision = 'auto' | 'require_approval' | 'blocked';

export interface OpsPolicyPreview {
  decision: OpsAutonomyDecision;
  reasons: string[];
  circuit_open_until: string | null;
  effective_limits: Record<string, number>;
  empty: boolean;
}

/** Per-task identity threaded into every ops runtime call (ledger + approval scope). */
export interface OpsToolRuntimeContext {
  taskRunId: string;
  parentRunId: string | null;
  traceId: string | null;
}

/** Shared preflight stats envelope consumed by the agent scheduler `_memory` contract. */
export interface OpsPreflightResult {
  summary: string;
  stats: {
    should_wake: boolean;
    payload: Record<string, unknown>;
    cursor_updates: Record<string, unknown>;
  };
}

export interface OpsHostShellRequest {
  mode: 'inspect' | 'apply';
  target_node: string;
  channel?: 'agent' | 'ssh' | 'auto';
  command: string;
  verify_command?: string;
  reason: string;
  timeout_seconds?: number;
  approval_node_id?: string;
}

/**
 * Runtime seam for the deterministic fleet-ops tools (Task 9). Implemented by
 * `buildOpsToolRuntime` (local-direct vs Hub-client routing) and by test
 * doubles. Pure structural typing only — no runtime imports in this module.
 */
export interface OpsToolRuntime {
  context: OpsToolRuntimeContext;
  /** True when this node forwards Hub-control work to a remote Hub over MCP. */
  isHubClientMode(): boolean;
  /** True when Hub-control work executes directly on the local node. */
  isHubControlMode(): boolean;
  getFleetSnapshot(args: { refresh?: boolean }): Promise<Record<string, unknown>>;
  runFleetPreflight(args: Record<string, unknown>): Promise<OpsPreflightResult>;
  runHygienePreflight(args: Record<string, unknown>): Promise<OpsPreflightResult>;
  getNodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>>;
  auditHubCache(): Promise<Record<string, unknown>>;
  /** Local-filesystem hygiene plan; always local regardless of Hub mode. */
  planLocalHygiene(): Promise<Record<string, unknown>>;
  getReleaseDryRun(params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  suggestAction(args: Record<string, unknown>): Promise<{
    action_kind: string;
    params: Record<string, unknown>;
    reasons: string[];
  }>;
  evaluatePolicy(args: {
    action_kind: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    preview?: { items?: number; bytes?: number };
  }): Promise<OpsPolicyPreview>;
  /** Returns execution stats; THROWS on blocked/unapproved/unverified outcomes. */
  executeRemediate(args: {
    action_kind: OpsActionKind;
    step_key: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    approval_node_id?: string;
  }): Promise<Record<string, unknown>>;
  /** Zero-model host inspect/apply execution (P58 ops.host-change). */
  executeHostShell?(args: OpsHostShellRequest): Promise<Record<string, unknown>>;
}

export interface OpsTargetSummary {
  id: string;
  online: boolean;
  managed: boolean;
  purpose: string | null;
  deploy_enabled: boolean;
  is_hub: boolean;
}

/**
 * Runtime seam for the read-only `ops_*` chat tools available to the
 * `ops/operator` role inside `generic_agent` (Task 11). Implemented by
 * `buildOpsQueryRuntimeHook` and by test doubles. Every method returns a
 * compact, size-bounded `Record` suitable for direct LLM tool-result feedback.
 */
export interface OpsQueryRuntimeHook {
  fleetOverview(args: { refresh?: boolean }): Promise<Record<string, unknown>>;
  nodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>>;
  localDiagnosticRunbook(args: { runbook_id: string; max_bytes?: number }): Promise<Record<string, unknown>>;
  storageOverview(): Promise<Record<string, unknown>>;
  incidentList(args: { status?: string; limit?: number }): Promise<Record<string, unknown>>;
  autonomyStatus(): Promise<Record<string, unknown>>;
}
