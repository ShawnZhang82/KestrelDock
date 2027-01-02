import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AUTO_READ_ONLY_TOOL_WORKER_TOOLS, MUTATING_DETERMINISTIC_TOOLS, PolicyViolationError } from './policy.js';
import {
  EXTERNAL_ANY_WORKER_REF,
  getRoleAllowedWorkers,
  getRoleDefaultWorkerRef,
  isWorkerRefAllowedForRole,
  parseWorkerRef,
} from './worker-registry.js';
import { resolveEffectiveAgentRuntime } from './agent-effective-config.js';
import type { AgentRegistryEntry, AgentDefinition, ValidateMcpBindingsFn } from './agent-registry.js';
import type { RoleRegistry } from './registry.js';
import type { RoleDefinition } from './types.js';
import type { SubagentInstanceRecord } from './store/subagent-instance-repository.js';

export const SUBAGENT_INSTANCE_ID_PREFIX = 'sa_';
export const SUBAGENT_POLICIES = ['auto_review', 'always_ask', 'auto_all'] as const;
export type SubagentPolicy = (typeof SUBAGENT_POLICIES)[number];

const AGENT_SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}\/[a-z0-9][a-z0-9_-]{0,47}$/;
const AGENT_WORKER_REF_RE = /^(?:builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/;

export const RuntimeSubagentSpecSchema = z
  .object({
    role: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(80).optional(),
    persona_overlay: z.string().trim().min(1).max(2000).optional(),
    focus_bias: z.array(z.string().trim().min(1).max(48)).max(8).optional(),
    reasoning_style: z.enum(['balanced', 'exploratory', 'conservative', 'adversarial']).optional(),
    model_tier: z.enum(['fast', 'balanced', 'deep_reasoning']).optional(),
    skills: z.array(z.string().regex(AGENT_SKILL_ID_RE)).max(12).optional(),
    mcp_tools: z
      .array(
        z
          .object({
            server: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
            allow: z.array(z.string().min(1)).min(1),
          })
          .strict(),
      )
      .optional(),
    preferred_worker: z.string().regex(AGENT_WORKER_REF_RE).optional(),
    data_policy: z.enum(['local_only', 'cloud_allowed']).optional(),
    model_backend: z.string().trim().min(1).max(128).optional(),
    model_id: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

export type RuntimeSubagentSpec = z.infer<typeof RuntimeSubagentSpecSchema>;

export function isSubagentInstanceId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(SUBAGENT_INSTANCE_ID_PREFIX);
}

export function createSubagentInstanceId(): string {
  return `${SUBAGENT_INSTANCE_ID_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export function validateRuntimeSubagentSpec(args: {
  spec: unknown;
  roleRegistry: RoleRegistry;
  parentDataPolicy: 'local_only' | 'cloud_allowed';
  validateMcpBindings?: ValidateMcpBindingsFn;
}): { spec: RuntimeSubagentSpec; role: RoleDefinition; dataPolicy: 'local_only' | 'cloud_allowed' } {
  const parsed = RuntimeSubagentSpecSchema.safeParse(args.spec);
  if (!parsed.success) {
    throw new PolicyViolationError(
      'invalid_subagent_spec',
      `Invalid runtime subagent spec: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}:${i.message}`).join('; ')}`,
    );
  }
  const spec = parsed.data;
  if (Boolean(spec.model_backend) !== Boolean(spec.model_id)) {
    throw new PolicyViolationError(
      'invalid_subagent_spec',
      'model_backend and model_id must both be set for a runtime subagent spec',
    );
  }

  const role = args.roleRegistry.resolve(spec.role);
  if (!role) {
    throw new PolicyViolationError('subagent_role_unavailable', `Unknown runtime subagent role '${spec.role}'`);
  }
  if (!role.enabled || role.groupEnabled === false) {
    throw new PolicyViolationError('subagent_role_unavailable', `Runtime subagent role '${role.id}' is disabled`);
  }

  const dataPolicy = spec.data_policy ?? role.data_policy ?? 'local_only';
  if (args.parentDataPolicy === 'local_only' && dataPolicy === 'cloud_allowed') {
    throw new PolicyViolationError(
      'delegation_policy_denied',
      `Runtime subagent data_policy 'cloud_allowed' exceeds parent 'local_only' policy`,
    );
  }

  if (spec.preferred_worker !== undefined) {
    try {
      parseWorkerRef(spec.preferred_worker);
    } catch {
      throw new PolicyViolationError('subagent_worker_not_allowed', `Invalid preferred_worker '${spec.preferred_worker}'`);
    }
    if (!isWorkerRefAllowedForRole(role, spec.preferred_worker)) {
      throw new PolicyViolationError(
        'subagent_worker_not_allowed',
        `preferred_worker '${spec.preferred_worker}' is not in Role '${role.id}' allowed_workers (${getRoleAllowedWorkers(role).join(', ')})`,
      );
    }
  }

  const pseudoAgent: AgentDefinition = {
    id: 'sa_spec_probe',
    version: '1.0.0',
    owner: 'runtime',
    role: role.id,
    enabled: true,
    description: spec.label ?? '',
    compatibility: { platforms: [], architectures: [] },
    ...(spec.preferred_worker !== undefined ? { preferred_worker: spec.preferred_worker } : {}),
    ...(spec.mcp_tools !== undefined ? { mcp_tools: spec.mcp_tools } : {}),
    ...(spec.skills !== undefined ? { skills: spec.skills } : {}),
    ...(spec.data_policy !== undefined ? { data_policy: spec.data_policy } : {}),
    ...(spec.model_backend !== undefined ? { model_backend: spec.model_backend } : {}),
    ...(spec.model_id !== undefined ? { model_id: spec.model_id } : {}),
  };
  try {
    resolveEffectiveAgentRuntime({
      role,
      agent: pseudoAgent,
      chatExposure: 'subagent',
      independent: false,
      subjectId: pseudoAgent.id,
      roleRegistry: args.roleRegistry,
      ...(args.validateMcpBindings ? { validateMcpBindings: args.validateMcpBindings } : {}),
    });
  } catch (err) {
    if (err instanceof PolicyViolationError) throw err;
    throw new PolicyViolationError('invalid_subagent_spec', err instanceof Error ? err.message : String(err));
  }

  return { spec: { ...spec, role: role.id }, role, dataPolicy };
}

export function buildEphemeralAgentEntry(args: {
  instance: SubagentInstanceRecord;
  roleRegistry: RoleRegistry;
}): AgentRegistryEntry | undefined {
  const { instance } = args;
  if (instance.status !== 'active') return undefined;
  const parsed = RuntimeSubagentSpecSchema.safeParse(instance.spec);
  if (!parsed.success) return undefined;
  const spec = parsed.data;
  const role = args.roleRegistry.get(instance.baseRole) ?? args.roleRegistry.resolve(instance.baseRole);
  if (!role) return undefined;
  const roleEnabled = Boolean(role.enabled && role.groupEnabled !== false);
  return {
    id: instance.instanceId,
    version: '1.0.0',
    owner: 'runtime',
    role: role.id,
    enabled: true,
    description: instance.label || spec.label || role.description || role.id,
    compatibility: { platforms: [], architectures: [] },
    ...(spec.preferred_worker !== undefined ? { preferred_worker: spec.preferred_worker } : {}),
    ...(spec.mcp_tools !== undefined ? { mcp_tools: spec.mcp_tools } : {}),
    ...(spec.skills !== undefined ? { skills: spec.skills } : {}),
    ...(spec.persona_overlay !== undefined ? { persona_overlay: spec.persona_overlay } : {}),
    ...(spec.reasoning_style !== undefined ? { reasoning_style: spec.reasoning_style } : {}),
    ...(spec.model_tier !== undefined ? { model_tier: spec.model_tier } : {}),
    ...(spec.focus_bias !== undefined ? { focus_bias: spec.focus_bias } : {}),
    ...(spec.data_policy !== undefined ? { data_policy: spec.data_policy } : {}),
    ...(spec.model_backend !== undefined ? { model_backend: spec.model_backend } : {}),
    ...(spec.model_id !== undefined ? { model_id: spec.model_id } : {}),
    chat_exposure: 'subagent',
    source: 'ephemeral_instance',
    role_enabled: roleEnabled,
    compatible: roleEnabled,
    compatibility_reason: roleEnabled ? null : `Role '${role.id}' is disabled`,
    effective_enabled: roleEnabled,
    deprecated: false,
    has_local_override: false,
  };
}

export function resolveEffectiveToolWorkerTool(inputs?: Record<string, unknown> | null): string {
  const explicit = inputs && typeof inputs['tool'] === 'string' ? inputs['tool'].trim() : '';
  if (explicit) return explicit;
  const toolArgs = inputs?.['tool_args'] && typeof inputs['tool_args'] === 'object' && !Array.isArray(inputs['tool_args'])
    ? (inputs['tool_args'] as Record<string, unknown>)
    : null;
  return toolArgs?.['pattern'] ? 'rg_search' : 'repo_snapshot';
}

export function isAutoReadOnlyToolWorkerTool(tool: string, role: RoleDefinition): boolean {
  return (
    AUTO_READ_ONLY_TOOL_WORKER_TOOLS.has(tool) &&
    !MUTATING_DETERMINISTIC_TOOLS.has(tool) &&
    Array.isArray(role.tools) &&
    role.tools.includes(tool)
  );
}

export const SUBAGENT_SESSION_GRANT_KIND = 'subagent';
export const SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS = 'subagent_local_analysis';
export const SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE = 'subagent_workspace_write';

export function resolveSubagentSessionGrantCategory(
  role: RoleDefinition,
  inputs?: Record<string, unknown>,
): string | null {
  if (role.permission_tier === 'admin' || role.permission_tier === 'deploy') return null;
  if (role.adapter === 'tool_worker') {
    const tool = resolveEffectiveToolWorkerTool(inputs);
    return isAutoReadOnlyToolWorkerTool(tool, role) ? SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS : null;
  }
  if (role.write_access === 'none') return SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS;
  return SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE;
}

export function shouldAutoExecuteUnderPolicy(args: {
  policy: SubagentPolicy;
  role: RoleDefinition;
  dataPolicy: 'local_only' | 'cloud_allowed';
  preferredWorker?: string;
  inputs?: Record<string, unknown>;
}): boolean {
  if (args.role.permission_tier === 'admin' || args.role.permission_tier === 'deploy') return false;
  if (args.policy === 'auto_all') return true;
  if (args.policy === 'always_ask') return false;
  if (args.dataPolicy !== 'local_only') return false;
  if (args.role.adapter === 'tool_worker') {
    return isAutoReadOnlyToolWorkerTool(resolveEffectiveToolWorkerTool(args.inputs), args.role);
  }
  if (args.role.write_access !== 'none') return false;
  try {
    const ref = args.preferredWorker?.trim() || getRoleDefaultWorkerRef(args.role);
    if (ref === EXTERNAL_ANY_WORKER_REF) return false;
    return parseWorkerRef(ref).kind === 'builtin';
  } catch {
    return false;
  }
}

export function matchesAllowedSubagentsForInstance(
  allowedSubagents: readonly string[] | undefined,
  entry: { id: string; role: string },
): boolean {
  if (allowedSubagents === undefined) return true;
  return (
    allowedSubagents.includes(entry.id) ||
    allowedSubagents.includes(entry.role) ||
    allowedSubagents.includes(`builtin:${entry.role}`) ||
    allowedSubagents.includes(`role:${entry.role}`)
  );
}

const REVIEW_INTENT_RES: RegExp[] = [
  /代码审查/,
  /审查代码/,
  /代码检查/,
  /检查代码/,
  /审查.{0,4}改动/,
  /检查.{0,4}改动/,
  /方案校验/,
  /校验方案/,
  /方案评审/,
  /评审方案/,
  /审查方案/,
  /\bcode\s+review\b/i,
  /\breview\s+(?:my|this|the)?\s*(?:code|changes|diff|pr)\b/i,
  /\breview\s+(?:this|the)\s+plan\b/i,
  /\bplan\s+(?:verification|review)\b/i,
];

export function detectReviewVerificationIntent(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return REVIEW_INTENT_RES.some((re) => re.test(s));
}
