/**
 * Compatibility projection separating durable Role execution policy from
 * optional model/inference bindings without changing the current YAML or RPC contract.
 */
import type { CapabilityBinding, RoleDefinition } from './types.js';
import type { EditionProfile } from './edition-profile.js';

export interface RoleExecutionPolicy {
  id: string;
  group: string;
  name: string;
  description: string;
  source: RoleDefinition['source'];
  groupEnabled: boolean;
  enabled: boolean;
  adapter: RoleDefinition['adapter'];
  worker_id?: string;
  on_failure_adapter?: RoleDefinition['on_failure_adapter'];
  data_policy: RoleDefinition['data_policy'];
  pre_pipeline: RoleDefinition['pre_pipeline'];
  post_pipeline: RoleDefinition['post_pipeline'];
  tool_command_profile?: string;
  soul: string;
  soulContent: string;
  skill_mode: RoleDefinition['skill_mode'];
  skills: string[];
  skillContents: RoleDefinition['skillContents'];
  tools: string[];
  mcp_tools: RoleDefinition['mcp_tools'];
  sandbox_profile: RoleDefinition['sandbox_profile'];
  write_access: RoleDefinition['write_access'];
  permission_tier?: RoleDefinition['permission_tier'];
  allow_nested_subagents: boolean;
  idempotent: boolean;
  max_retries: number;
  queue_priority?: number;
  max_concurrent_tasks?: number | null;
  timeout_seconds: number;
  max_turns: number;
  result_schema: string;
}

export interface RoleInferenceBinding {
  mode: 'none' | 'capability_bound' | 'unresolved';
  capability: string | null;
  backend?: string;
  model_id?: string;
  quant?: string;
  adapter?: CapabilityBinding['adapter'];
  reasoning_mode?: CapabilityBinding['reasoning_mode'];
  thinking_budget?: number;
  max_context_tokens?: number;
  max_output_tokens?: number;
  multiTurnToolLoop: boolean;
}

export interface RoleLayers {
  policy: RoleExecutionPolicy;
  inference: RoleInferenceBinding;
}

export function splitRoleDefinition(
  role: RoleDefinition,
  capabilityBindings: Readonly<Record<string, CapabilityBinding>> = {},
  editionProfile?: EditionProfile,
): RoleLayers {
  const policy: RoleExecutionPolicy = {
    id: role.id, group: role.group, name: role.name, description: role.description,
    source: role.source, groupEnabled: role.groupEnabled, enabled: role.enabled,
    adapter: role.adapter,
    ...(role.worker_id ? { worker_id: role.worker_id } : {}),
    ...(role.on_failure_adapter ? { on_failure_adapter: role.on_failure_adapter } : {}),
    data_policy: role.data_policy,
    pre_pipeline: role.pre_pipeline.map((step) => ({ ...step, ...(step.args ? { args: { ...step.args } } : {}) })),
    post_pipeline: role.post_pipeline.map((step) => ({ ...step, ...(step.args ? { args: { ...step.args } } : {}) })),
    ...(role.tool_command_profile ? { tool_command_profile: role.tool_command_profile } : {}),
    soul: role.soul, soulContent: role.soulContent, skill_mode: role.skill_mode,
    skills: [...role.skills],
    skillContents: role.skillContents.map((skill) => ({ ...skill })),
    tools: [...role.tools],
    mcp_tools: role.mcp_tools.map((binding) => ({ server: binding.server, allow: [...binding.allow] })),
    sandbox_profile: role.sandbox_profile, write_access: role.write_access,
    ...(role.permission_tier ? { permission_tier: role.permission_tier } : {}),
    allow_nested_subagents: role.allow_nested_subagents, idempotent: role.idempotent,
    max_retries: role.max_retries,
    ...(role.queue_priority !== undefined ? { queue_priority: role.queue_priority } : {}),
    ...(role.max_concurrent_tasks !== undefined ? { max_concurrent_tasks: role.max_concurrent_tasks } : {}),
    timeout_seconds: role.timeout_seconds, max_turns: role.max_turns, result_schema: role.result_schema,
  };

  const inferenceEnabled = editionProfile?.features.modelBackends !== false;
  const configuredBinding = inferenceEnabled && role.capability
    ? capabilityBindings[role.capability] ?? null
    : null;
  const binding = configuredBinding?.capability === role.capability ? configuredBinding : null;
  const inferenceCapability = inferenceEnabled ? role.capability : null;

  return {
    policy,
    inference: {
      mode: !inferenceCapability ? 'none' : binding ? 'capability_bound' : 'unresolved',
      capability: inferenceCapability,
      ...(binding ? {
        backend: binding.backend,
        model_id: binding.model_id,
        ...(binding.quant ? { quant: binding.quant } : {}),
        adapter: binding.adapter,
        reasoning_mode: binding.reasoning_mode,
        ...(binding.thinking_budget !== undefined ? { thinking_budget: binding.thinking_budget } : {}),
        max_context_tokens: binding.max_context_tokens,
        max_output_tokens: binding.max_output_tokens,
      } : {}),
      multiTurnToolLoop: Boolean(binding && role.max_turns > 1),
    },
  };
}
