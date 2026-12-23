import type { AgentRegistryEntry } from './agent-registry.js';
import type { CapabilityBinding, McpNetworkPolicy, RoleDefinition, WorkerAdapterName } from './types.js';
import { getRoleAllowedWorkers, getRoleDefaultWorkerRef } from './worker-registry.js';

export type CapabilityVerificationStatus =
  | 'verified'
  | 'partial'
  | 'unavailable'
  | 'not_checked'
  | 'not_required'
  | 'declared_only';

export interface AgentCapabilityProfile {
  profile_version: 1;
  generated_at: string;
  verification_requested: boolean;
  agent: {
    id: string;
    version: string;
    active_version?: string;
    rollout_candidate?: boolean;
    owner: string;
    effective_enabled: boolean;
  };
  role: {
    id: string;
    group: string;
    source: string;
    enabled: boolean;
  };
  declared: {
    task_classes: Array<{ id: string; source: 'role_registry' }>;
    worker: {
      adapter: RoleDefinition['adapter'];
      worker_id: string | null;
      on_failure_adapter: RoleDefinition['on_failure_adapter'] | null;
      /** P20.3: Effective role worker allowlist and default worker ref. */
      allowed_workers?: string[];
      default_worker?: string;
      agent_preferred_worker?: string | null;
      agent_network_scope?: 'local_only' | 'any' | null;
    };
    tools: {
      built_in: string[];
      mcp: Array<{ server: string; allow: string[] }>;
    };
    backend: {
      capability_id: string;
      backend: string;
      model_id: string;
      quant: string | null;
      reasoning_mode: string;
      thinking_budget: number | null;
      max_context_tokens: number;
      max_output_tokens: number;
      supports_vision?: boolean;
    } | null;
    limits: {
      max_turns: number;
      timeout_seconds: number;
      max_retries: number;
      max_concurrent_tasks: number | null;
    };
    data_access: {
      data_policy: RoleDefinition['data_policy'];
      permission_tier: NonNullable<RoleDefinition['permission_tier']>;
      sandbox_profile: RoleDefinition['sandbox_profile'];
      write_access: RoleDefinition['write_access'];
      skills: string[];
    };
    result_schema: string;
  };
  verified: {
    role: { status: 'verified'; evidence: 'role_registry' };
    built_in_tools: {
      status: CapabilityVerificationStatus;
      allowed: string[];
      denied: Array<{ name: string; reason_code: string }>;
    };
    mcp_tools: {
      status: CapabilityVerificationStatus;
      resolved: string[];
      missing: string[];
      reason_code: string | null;
      evidence: 'live_mcp_discovery' | null;
    };
    worker: {
      status: CapabilityVerificationStatus;
      reason_code: string | null;
      evidence: 'executable_resolution' | null;
      /** P20.3: Per-worker eligibility & effective network policy across the role allowlist. */
      eligible_workers?: Array<{
        worker_ref: string;
        adapter: WorkerAdapterName;
        worker_id: string | null;
        available: boolean;
        enabled: boolean;
        effective_network_policy: McpNetworkPolicy | null;
        reason_code: string | null;
      }>;
    };
    backend: {
      status: CapabilityVerificationStatus;
      health_ok: boolean | null;
      model_available: boolean | null;
      latency_ms: number | null;
      reason_code: string | null;
      evidence: 'backend_health_check' | null;
    };
    context_limits: {
      status: 'declared_only' | 'not_required';
      observed_context_tokens: number | null;
      reason_code: string;
    };
  };
  overall_status: CapabilityVerificationStatus;
}

export function buildDeclaredAgentCapabilityProfile(
  agent: AgentRegistryEntry,
  role: RoleDefinition,
  capabilityBinding: CapabilityBinding | null,
): AgentCapabilityProfile {
  const backendDeclared = capabilityBinding ? {
    capability_id: role.capability ?? '',
    backend: capabilityBinding.backend,
    model_id: capabilityBinding.model_id,
    quant: capabilityBinding.quant ?? null,
    reasoning_mode: capabilityBinding.reasoning_mode,
    thinking_budget: capabilityBinding.thinking_budget ?? null,
    max_context_tokens: capabilityBinding.max_context_tokens,
    max_output_tokens: capabilityBinding.max_output_tokens,
    ...(capabilityBinding.supports_vision !== undefined ? { supports_vision: capabilityBinding.supports_vision } : {}),
  } : null;
  const hasBuiltInTools = role.tools.length > 0;
  const hasMcpTools = role.mcp_tools.length > 0;
  const roleEnabled = role.enabled && role.groupEnabled;
  const declared: AgentCapabilityProfile['declared'] = {
    task_classes: [
      { id: role.group, source: 'role_registry' },
      { id: role.id, source: 'role_registry' },
    ],
    worker: {
      adapter: role.adapter,
      worker_id: role.worker_id ?? null,
      on_failure_adapter: role.on_failure_adapter ?? null,
      allowed_workers: getRoleAllowedWorkers(role),
      default_worker: getRoleDefaultWorkerRef(role),
      agent_preferred_worker: agent.preferred_worker ?? null,
      agent_network_scope: agent.network_scope ?? null,
    },
    tools: {
      built_in: [...role.tools],
      mcp: role.mcp_tools.map((binding) => ({ server: binding.server, allow: [...binding.allow] })),
    },
    backend: backendDeclared,
    limits: {
      max_turns: role.max_turns,
      timeout_seconds: role.timeout_seconds,
      max_retries: role.max_retries,
      max_concurrent_tasks: role.max_concurrent_tasks ?? null,
    },
    data_access: {
      data_policy: role.data_policy,
      permission_tier: role.permission_tier ?? 'read',
      sandbox_profile: role.sandbox_profile,
      write_access: role.write_access,
      skills: [...role.skills],
    },
    result_schema: role.result_schema,
  };
  const profile: AgentCapabilityProfile = {
    profile_version: 1,
    generated_at: new Date().toISOString(),
    verification_requested: false,
    agent: {
      id: agent.id,
      version: agent.version,
      ...(agent.active_version ? { active_version: agent.active_version } : {}),
      rollout_candidate: agent.rollout_candidate === true,
      owner: agent.owner,
      effective_enabled: agent.effective_enabled,
    },
    role: {
      id: role.id,
      group: role.group,
      source: role.source,
      enabled: roleEnabled,
    },
    declared,
    verified: {
      role: { status: 'verified', evidence: 'role_registry' },
      built_in_tools: {
        status: hasBuiltInTools ? 'not_checked' : 'not_required',
        allowed: [],
        denied: [],
      },
      mcp_tools: {
        status: hasMcpTools ? 'not_checked' : 'not_required',
        resolved: [],
        missing: [],
        reason_code: null,
        evidence: null,
      },
      worker: {
        status: role.adapter === 'cli_worker' ? 'not_checked' : 'declared_only',
        reason_code: null,
        evidence: null,
      },
      backend: {
        status: role.capability ? (backendDeclared ? 'not_checked' : 'unavailable') : 'not_required',
        health_ok: null,
        model_available: null,
        latency_ms: null,
        reason_code: role.capability && !backendDeclared ? 'capability_binding_missing' : null,
        evidence: null,
      },
      context_limits: {
        status: backendDeclared ? 'declared_only' : 'not_required',
        observed_context_tokens: null,
        reason_code: backendDeclared
          ? 'backend_health_api_does_not_report_actual_context_window'
          : 'no_backend_context_limit_declared',
      },
    },
    overall_status: (hasBuiltInTools || hasMcpTools || role.adapter === 'cli_worker' || backendDeclared)
      ? 'not_checked'
      : 'declared_only',
  };
  return profile;
}
