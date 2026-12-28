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

export interface OpsTargetSummary {
  id: string;
  online: boolean;
  managed: boolean;
  purpose: string | null;
  deploy_enabled: boolean;
  is_hub: boolean;
}
