import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { RoleRegistry } from './registry.js';
import type { RoleMcpToolBinding } from './types.js';
import { AGENT_WORKSPACE_EXTRA_TOOLS, isSystemOverlayAgentId, resolveEffectiveAgentRuntime } from './agent-effective-config.js';
import { PERMISSION_PROFILE_IDS, type PermissionProfileId } from './permission-profile.js';
import {
  BUILTIN_SYSTEM_ASSISTANT_IDS,
  computeAgentDisplayName,
  hasRuntimeOverlayFields,
  isBuiltinSystemAssistantId,
  validateAvatarValue,
  validateNickname,
} from './agent-display.js';
export { isSystemOverlayAgentId } from './agent-effective-config.js';

const AGENT_ID_RE = /^(?:[a-z][a-z0-9_-]{0,47}|(?:builtin|role):[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47})$/;
const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const AGENT_REGISTRY_VERSION_V1 = 1;
const AGENT_REGISTRY_VERSION = 2;
const MAX_AGENT_REGISTRY_BYTES = 2 * 1024 * 1024;

export const AgentCompatibilitySchema = z.object({
  platforms: z.array(z.enum(['linux', 'darwin', 'win32'])).default([]),
  architectures: z.array(z.string().regex(/^[a-z0-9_]{1,16}$/)).default([]),
}).strict();

const AGENT_WORKER_REF_RE =
  /^(?:builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/;

const AgentMcpToolBindingSchema = z.object({
  server: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  allow: z.array(z.string().min(1)).min(1),
}).strict();

/**
 * Validates and returns the tighten-only intersection of an Agent's optional
 * mcp_tools subset against its parent Role's mcp_tools allowlist ceiling.
 * - `undefined`: inherit the Role's full mcp_tools unchanged.
 * - `[]`: explicitly disable all external MCP tools for this Agent.
 * - non-empty: every server and tool must be allowed by the parent Role.
 */
export function narrowRoleMcpTools(
  roleMcpTools: readonly RoleMcpToolBinding[],
  agentMcpTools: readonly RoleMcpToolBinding[] | undefined,
  agentId?: string,
): RoleMcpToolBinding[] {
  if (agentMcpTools === undefined) {
    return roleMcpTools.map((b) => ({ server: b.server, allow: [...b.allow] }));
  }
  if (agentMcpTools.length === 0) {
    return [];
  }
  const roleByServer = new Map<string, Set<string>>();
  for (const binding of roleMcpTools) {
    const existing = roleByServer.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) existing.add(tool);
    roleByServer.set(binding.server, existing);
  }
  const narrowed = new Map<string, Set<string>>();
  const label = agentId ? `Agent '${agentId}'` : 'Agent';
  for (const binding of agentMcpTools) {
    const allowedByRole = roleByServer.get(binding.server);
    if (!allowedByRole) {
      throw new Error(
        `${label} cannot widen mcp_tools: server '${binding.server}' is not authorized by its role`,
      );
    }
    const roleAllowsAll = allowedByRole.has('*');
    const target = narrowed.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) {
      if (!roleAllowsAll && !allowedByRole.has(tool)) {
        throw new Error(
          `${label} cannot widen mcp_tools: tool '${binding.server}/${tool}' is not authorized by its role`,
        );
      }
      target.add(tool);
    }
    narrowed.set(binding.server, target);
  }
  return Array.from(narrowed.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, allowSet]) => ({ server, allow: Array.from(allowSet).sort() }));
}

/**
 * Agent metadata intentionally contains no execution grants. Tools, permission
 * tiers, data policy, backend selection and write access remain owned by RoleRegistry.
 * Optional mcp_tools and cognitive profile overlays may ONLY narrow or guide — never widen Role permissions.
 */
export const AGENT_REASONING_STYLES = ['balanced', 'exploratory', 'conservative', 'adversarial'] as const;
export type AgentReasoningStyle = (typeof AGENT_REASONING_STYLES)[number];

export const AGENT_MODEL_TIERS = ['fast', 'balanced', 'deep_reasoning'] as const;
export type AgentModelTier = (typeof AGENT_MODEL_TIERS)[number];

const AGENT_MEMORY_NAMESPACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;
const AGENT_SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}\/[a-z0-9][a-z0-9_-]{0,47}$/;
const AGENT_ALLOWED_WORKFLOW_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** Chat-facing system assistants that can never be hidden or deleted (only reset via overlay removal). */
function isProtectedSystemAssistantId(id: string): boolean {
  return isBuiltinSystemAssistantId(id);
}

const AgentExtraToolSchema = z.enum(AGENT_WORKSPACE_EXTRA_TOOLS);

function assertModelOverridePair(obj: { model_backend?: string | null; model_id?: string | null }): void {
  const hasBackend = Boolean(obj.model_backend && obj.model_backend.trim());
  const hasModel = Boolean(obj.model_id && obj.model_id.trim());
  if (hasBackend !== hasModel) {
    throw new Error('model_backend and model_id must be set together (provide both or omit both)');
  }
}

const AgentBuiltinToolsSchema = z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(64);

export const FederationExposureSchema = z.enum(['off', 'metadata_only', 'callable']);
export type FederationExposure = z.infer<typeof FederationExposureSchema>;
const FED_CALLER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const AgentDefinitionSchema = z.object({
  id: z.string().regex(AGENT_ID_RE),
  version: z.string().regex(SEMVER_RE),
  owner: z.string().trim().min(1).max(128),
  role: z.string().regex(ROLE_ID_RE),
  enabled: z.boolean().default(true),
  description: z.string().max(512).default(''),
  compatibility: AgentCompatibilitySchema.prefault({}),
  /** Optional worker preference; must belong to the referenced role's allowed_workers allowlist. */
  preferred_worker: z.string().regex(AGENT_WORKER_REF_RE).optional(),
  /** Optional tighten-only network scope; never loosens a local_only role. */
  network_scope: z.enum(['local_only', 'any']).optional(),
  /** Optional tighten-only MCP subset; [] disables external MCP for this Agent. */
  mcp_tools: z.array(AgentMcpToolBindingSchema).optional(),
  /** P39.1: Optional Agent-scoped shared skills (required_tools must be subset of bound Role tools). */
  skills: z.array(z.string().regex(AGENT_SKILL_ID_RE)).max(12).optional(),
  /** P36.1: Optional tighten-only persona & rubric guidance layered atop the bound Role. */
  persona_overlay: z.string().trim().min(1).max(2000).optional(),
  /** P36.1: Cognitive style bias for multi-agent differentiation. */
  reasoning_style: z.enum(AGENT_REASONING_STYLES).optional(),
  /** P36.1: Preferred model cost/depth tier hint (never violates Role data_policy). */
  model_tier: z.enum(AGENT_MODEL_TIERS).optional(),
  /** P36.1: Concise domain/review focus tags (e.g. ["security", "concurrency"]). */
  focus_bias: z.array(z.string().trim().min(1).max(48)).max(8).optional(),
  /** P36.1: Persistent P35 agent memory namespace linked to this Agent. */
  memory_namespace: z.string().regex(AGENT_MEMORY_NAMESPACE_RE).optional(),
  /** P40.2: Optional explicit allowlist of published workflow IDs this Agent may invoke (default disabled fail-closed). */
  allowed_workflows: z.array(z.string().regex(AGENT_ALLOWED_WORKFLOW_ID_RE)).max(16).optional(),
  chat_exposure: z.enum(['assistant', 'subagent']).optional(),
  soul: z.string().trim().min(1).max(12000).optional(),
  delegation_enabled: z.boolean().optional(),
  allowed_subagents: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  data_policy: z.enum(['local_only', 'cloud_allowed']).optional(),
  model_backend: z.string().trim().min(1).max(128).optional(),
  model_id: z.string().trim().min(1).max(256).optional(),
  extra_tools: z.array(AgentExtraToolSchema).max(10).optional(),
  /** Explicit builtin tool subset; when present (including []) extra_tools is ignored. */
  tools: AgentBuiltinToolsSchema.optional(),
  max_turns: z.number().int().min(1).max(40).optional(),
  subagent_policy: z.enum(['auto_review', 'always_ask', 'auto_all']).optional(),
  permission_profile: z.enum(PERMISSION_PROFILE_IDS).optional(),
  /** P50.1: Federated directory discoverability & remote invoke policy (default 'off' = fail-closed). */
  federation_exposure: FederationExposureSchema.optional(),
  federation_allowed_callers: z.array(z.string().regex(FED_CALLER_ID_RE)).max(32).optional(),
  federation_max_concurrent: z.number().int().min(1).max(32).optional(),
}).strict();

const AgentOverlayEntrySchema = z.object({
  hidden: z.boolean().optional(),
  chat_pinned: z.boolean().optional(),
  enabled: z.boolean().optional(),
  description: z.string().max(512).optional(),
  nickname: z.string().trim().min(1).max(32).optional(),
  avatar: z.string().trim().min(1).max(512).optional(),
  preferred_worker: z.string().regex(AGENT_WORKER_REF_RE).optional(),
  network_scope: z.enum(['local_only', 'any']).optional(),
  mcp_tools: z.array(AgentMcpToolBindingSchema).optional(),
  skills: z.array(z.string().regex(AGENT_SKILL_ID_RE)).max(12).optional(),
  persona_overlay: z.string().trim().min(1).max(2000).optional(),
  soul: z.string().trim().min(1).max(12000).optional(),
  reasoning_style: z.enum(AGENT_REASONING_STYLES).optional(),
  model_tier: z.enum(AGENT_MODEL_TIERS).optional(),
  focus_bias: z.array(z.string().trim().min(1).max(48)).max(8).optional(),
  memory_namespace: z.string().regex(AGENT_MEMORY_NAMESPACE_RE).optional(),
  allowed_workflows: z.array(z.string().regex(AGENT_ALLOWED_WORKFLOW_ID_RE)).max(16).optional(),
  delegation_enabled: z.boolean().optional(),
  allowed_subagents: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  data_policy: z.enum(['local_only', 'cloud_allowed']).optional(),
  model_backend: z.string().trim().min(1).max(128).optional(),
  model_id: z.string().trim().min(1).max(256).optional(),
  extra_tools: z.array(AgentExtraToolSchema).max(10).optional(),
  tools: AgentBuiltinToolsSchema.optional(),
  max_turns: z.number().int().min(1).max(40).optional(),
  subagent_policy: z.enum(['auto_review', 'always_ask', 'auto_all']).optional(),
  permission_profile: z.enum(PERMISSION_PROFILE_IDS).optional(),
  federation_exposure: FederationExposureSchema.optional(),
  federation_allowed_callers: z.array(z.string().regex(FED_CALLER_ID_RE)).max(32).optional(),
  federation_max_concurrent: z.number().int().min(1).max(32).optional(),
}).strict();

type StoredAgentOverlay = z.infer<typeof AgentOverlayEntrySchema>;

const AgentOverlayPatchSchema = z.object({
  hidden: z.boolean().optional(),
  chat_pinned: z.boolean().nullable().optional(),
  enabled: z.boolean().optional(),
  description: z.string().max(512).optional(),
  nickname: z.string().trim().max(32).nullable().optional(),
  avatar: z.string().max(512).nullable().optional(),
  preferred_worker: z.string().regex(AGENT_WORKER_REF_RE).nullable().optional(),
  network_scope: z.enum(['local_only', 'any']).nullable().optional(),
  mcp_tools: z.array(AgentMcpToolBindingSchema).nullable().optional(),
  skills: z.array(z.string().regex(AGENT_SKILL_ID_RE)).max(12).nullable().optional(),
  persona_overlay: z.string().max(2000).nullable().optional(),
  soul: z.string().max(12000).nullable().optional(),
  reasoning_style: z.enum(AGENT_REASONING_STYLES).nullable().optional(),
  model_tier: z.enum(AGENT_MODEL_TIERS).nullable().optional(),
  focus_bias: z.array(z.string().trim().min(1).max(48)).max(8).nullable().optional(),
  memory_namespace: z.string().max(96).nullable().optional(),
  allowed_workflows: z.array(z.string().regex(AGENT_ALLOWED_WORKFLOW_ID_RE)).max(16).nullable().optional(),
  delegation_enabled: z.boolean().nullable().optional(),
  allowed_subagents: z.array(z.string().trim().min(1).max(128)).max(64).nullable().optional(),
  data_policy: z.enum(['local_only', 'cloud_allowed']).nullable().optional(),
  model_backend: z.string().trim().min(1).max(128).nullable().optional(),
  model_id: z.string().trim().min(1).max(256).nullable().optional(),
  extra_tools: z.array(AgentExtraToolSchema).max(10).nullable().optional(),
  tools: AgentBuiltinToolsSchema.nullable().optional(),
  max_turns: z.number().int().min(1).max(40).nullable().optional(),
  subagent_policy: z.enum(['auto_review', 'always_ask', 'auto_all']).nullable().optional(),
  permission_profile: z.enum(PERMISSION_PROFILE_IDS).nullable().optional(),
  federation_exposure: FederationExposureSchema.nullable().optional(),
  federation_allowed_callers: z.array(z.string().regex(FED_CALLER_ID_RE)).max(32).nullable().optional(),
  federation_max_concurrent: z.number().int().min(1).max(32).nullable().optional(),
}).strict();

const AgentOverlayFileSchema = z.object({
  version: z.literal(1),
  overlays: z.record(z.string(), AgentOverlayEntrySchema).default({}),
}).strict();

const REASONING_STYLE_DIRECTIVES: Record<AgentReasoningStyle, string> = {
  balanced: 'Balance rigor, clarity, and execution speed.',
  exploratory: 'Explore alternative hypotheses, edge cases, and creative trade-offs before converging.',
  conservative: 'Prioritize minimal risk, strict backward compatibility, and conservative verifiable changes.',
  adversarial: 'Actively challenge assumptions, hunt for security/correctness flaws, and provide concrete counterexamples.',
};

/**
 * P36.1 — Builds a bounded, tighten-only cognitive profile block for prompt context injection.
 * Never widens Role tools, permission_tier, or data_policy.
 */
export function buildAgentProfileOverlayText(
  agent: Pick<
    AgentDefinition,
    'id' | 'persona_overlay' | 'reasoning_style' | 'model_tier' | 'focus_bias' | 'memory_namespace'
  >,
  memoryEntries: ReadonlyArray<{
    entryKey: string;
    kind: string;
    status?: string;
    value: unknown;
    summary?: string | null;
  }> = [],
): string {
  // P53.4 safety invariant: unconfirmed 'proposed' rules must NEVER be injected into prompts.
  const activeMemories = memoryEntries.filter((e) => e.status !== 'proposed');
  const hasProfile =
    Boolean(agent.persona_overlay) ||
    Boolean(agent.reasoning_style) ||
    Boolean(agent.focus_bias && agent.focus_bias.length > 0) ||
    activeMemories.length > 0;
  if (!hasProfile) return '';

  const lines: string[] = [
    `## Agent Profile: ${agent.id}`,
    'Safety invariant: This profile refines perspective and reasoning style only; never exceed the bound Role permissions, tools, or data_policy.',
  ];
  if (agent.reasoning_style) {
    lines.push(
      `- **Reasoning Style (${agent.reasoning_style})**: ${REASONING_STYLE_DIRECTIVES[agent.reasoning_style]}`,
    );
  }
  if (agent.focus_bias && agent.focus_bias.length > 0) {
    lines.push(`- **Focus Bias**: ${agent.focus_bias.join(', ')}`);
  }
  if (agent.persona_overlay) {
    lines.push('### Persona Guidance');
    lines.push(agent.persona_overlay);
  }
  if (activeMemories.length > 0) {
    const confirmedRules = activeMemories.filter((e) => e.kind === 'rule');
    const otherMemories = activeMemories.filter((e) => e.kind !== 'rule');
    if (confirmedRules.length > 0) {
      lines.push(`### Confirmed Rules (${agent.memory_namespace ?? agent.id})`);
      for (const entry of confirmedRules.slice(0, 6)) {
        const rendered =
          entry.summary ??
          (typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value));
        lines.push(`- [rule] **${entry.entryKey}**: ${rendered.slice(0, 260)}`);
      }
    }
    if (otherMemories.length > 0) {
      lines.push(`### Persistent Memory (${agent.memory_namespace ?? agent.id})`);
      for (const entry of otherMemories.slice(0, 12)) {
        const rendered =
          entry.summary ??
          (typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value));
        lines.push(`- [${entry.kind}] **${entry.entryKey}**: ${rendered.slice(0, 260)}`);
      }
    }
  }
  const combined = lines.join('\n');
  return combined.length > 4500 ? `${combined.slice(0, 4500)}\n...(truncated)` : combined;
}

const AgentRegistryFileV1Schema = z.object({
  version: z.literal(AGENT_REGISTRY_VERSION_V1),
  agents: z.record(z.string(), AgentDefinitionSchema).default({}),
}).strict();

const AgentReleaseSchema = AgentDefinitionSchema.extend({
  deprecated: z.boolean().default(false),
  deprecation_note: z.string().max(512).nullable().default(null),
}).strict();

export const AgentRolloutPolicySchema = z.discriminatedUnion('strategy', [
  z.object({
    strategy: z.literal('percentage'),
    candidate_version: z.string().regex(SEMVER_RE),
    percentage: z.number().int().min(0).max(100),
    salt: z.string().min(8).max(64),
  }).strict(),
  z.object({
    strategy: z.literal('allowlist'),
    candidate_version: z.string().regex(SEMVER_RE),
    initiator_ids: z.array(z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/)).max(500),
  }).strict(),
]).superRefine((policy, ctx) => {
  if (policy.strategy === 'allowlist' && new Set(policy.initiator_ids).size !== policy.initiator_ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'allowlist initiator IDs must be unique' });
  }
});

const AgentCatalogSchema = z.object({
  active_version: z.string().regex(SEMVER_RE),
  releases: z.record(z.string(), AgentReleaseSchema),
  rollout: AgentRolloutPolicySchema.nullable().default(null),
}).strict().superRefine((catalog, ctx) => {
  const activeRelease = catalog.releases[catalog.active_version];
  if (!activeRelease) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'active_version must reference a stored Agent release' });
  } else if (!activeRelease.enabled || activeRelease.deprecated) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'active_version must reference an enabled non-deprecated release' });
  }
  let owner: string | null = null;
  for (const [version, release] of Object.entries(catalog.releases)) {
    if (version !== release.version) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'release map key must match release.version' });
    if (owner !== null && owner !== release.owner) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Agent owner cannot change between versions' });
    owner = release.owner;
  }
  if (catalog.rollout) {
    const candidate = catalog.releases[catalog.rollout.candidate_version];
    if (!candidate || candidate.version === catalog.active_version || candidate.deprecated || !candidate.enabled) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'rollout candidate must be a different enabled, non-deprecated stored release' });
    }
  }
});

const AgentRegistryFileV2Schema = z.object({
  version: z.literal(AGENT_REGISTRY_VERSION),
  agents: z.record(z.string(), AgentCatalogSchema).default({}),
}).strict();

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export type AgentCompatibility = z.infer<typeof AgentCompatibilitySchema>;
export type AgentReleaseDefinition = z.infer<typeof AgentReleaseSchema>;
export type AgentRolloutPolicy = z.infer<typeof AgentRolloutPolicySchema>;
export interface AgentVersionView {
  agent_id: string;
  version: string;
  role: string;
  active: boolean;
  deprecated: boolean;
  enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  rollout_candidate: boolean;
  rollout_strategy: 'percentage' | 'allowlist' | null;
  deprecation_note?: string | null;
  owner?: string;
}
export interface AgentRegistryEntry extends AgentDefinition {
  nickname?: string;
  avatar?: string;
  chat_pinned?: boolean;
  /** True only when user explicitly saved chat_pinned: true in overlay (overrides auto-folding). */
  chat_pinned_explicit?: boolean;
  name?: string;
  display_name?: string;
  source: 'builtin_role' | 'role_alias' | 'local_registry' | 'ephemeral_instance';
  role_enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  effective_enabled: boolean;
  active_version?: string;
  deprecated?: boolean;
  rollout_candidate?: boolean;
  rollout_strategy?: 'percentage' | 'allowlist' | null;
  rollout_percentage?: number | null;
  has_local_override?: boolean;
}

export type ValidateMcpBindingsFn = (
  subjectId: string,
  dataPolicy: 'local_only' | 'cloud_allowed',
  bindings: RoleMcpToolBinding[],
) => void;

export interface AgentRegistryRuntime {
  platform?: NodeJS.Platform;
  architecture?: string;
  overlaysPath?: string;
  validateMcpBindings?: ValidateMcpBindingsFn;
}

export interface AgentRegistryListOptions {
  enabledOnly?: boolean;
  /** P28.1: When true, exclude implicit builtin_role and role_alias mappings. */
  explicitOnly?: boolean;
}

interface AgentCatalogRecord {
  active_version: string;
  releases: Record<string, AgentReleaseDefinition>;
  rollout: AgentRolloutPolicy | null;
}

export class AgentRegistry {
  public readonly configPath: string;
  private roleRegistry: RoleRegistry;
  private readonly runtime: {
    platform: NodeJS.Platform;
    architecture: string;
    overlaysPath: string;
    validateMcpBindings?: ValidateMcpBindingsFn;
  };
  private tombstonedIds = new Set<string>();
  private unavailableCatalogIds = new Set<string>();
  private ephemeralAgentResolver: ((id: string) => AgentRegistryEntry | undefined) | undefined;
  private entries = new Map<string, AgentRegistryEntry>();
  private catalogs = new Map<string, AgentCatalogRecord>();

  constructor(roleRegistry: RoleRegistry, configPath: string, runtime: AgentRegistryRuntime = {}) {
    this.roleRegistry = roleRegistry;
    this.configPath = path.resolve(configPath);
    this.runtime = {
      platform: runtime.platform ?? process.platform,
      architecture: runtime.architecture ?? process.arch,
      overlaysPath: runtime.overlaysPath ?? path.join(path.dirname(this.configPath), 'agent-overlays.yaml'),
      ...(runtime.validateMcpBindings ? { validateMcpBindings: runtime.validateMcpBindings } : {}),
    };
    this.reload();
  }

  private readLocalCatalogs(): Map<string, AgentCatalogRecord> {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.configPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new Map();
      throw error;
    }
    if (stat.size > MAX_AGENT_REGISTRY_BYTES) {
      throw new Error(`Agent registry exceeds the ${MAX_AGENT_REGISTRY_BYTES}-byte size limit`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Agent registry must be a regular non-symlink file: ${this.configPath}`);
    }
    const parsed = parseYaml(fs.readFileSync(this.configPath, 'utf8')) as unknown;
    const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const catalogs = new Map<string, AgentCatalogRecord>();
    this.unavailableCatalogIds = new Set<string>();
    if (raw['version'] === AGENT_REGISTRY_VERSION_V1) {
      const v1 = AgentRegistryFileV1Schema.parse(parsed);
      for (const [id, definition] of Object.entries(v1.agents)) {
        if (id !== definition.id) throw new Error(`Agent registry key '${id}' does not match entry id '${definition.id}'`);
        catalogs.set(id, {
          active_version: definition.version,
          releases: {
            [definition.version]: AgentReleaseSchema.parse({ ...definition, deprecated: false, deprecation_note: null }),
          },
          rollout: null,
        });
      }
    } else if (raw['version'] === AGENT_REGISTRY_VERSION) {
      const v2 = AgentRegistryFileV2Schema.parse(parsed);
      for (const [id, catalog] of Object.entries(v2.agents)) catalogs.set(id, catalog);
    } else {
      throw new Error('Unsupported Agent registry schema version');
    }

    for (const [id, catalog] of catalogs) {
      if (id.startsWith('builtin:') || id.startsWith('role:')) {
        throw new Error(`Agent ID '${id}' uses a reserved namespace`);
      }
      if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id)) throw new Error(`Invalid custom Agent ID '${id}'`);
      let owner: string | null = null;
      try {
        for (const [version, release] of Object.entries(catalog.releases)) {
          if (release.id !== id || release.version !== version) {
            throw new Error(`Agent release '${id}@${version}' has mismatched identity metadata`);
          }
          if (owner !== null && owner !== release.owner) throw new Error(`Agent '${id}' cannot change owner between releases`);
          owner = release.owner;
          const role = this.roleRegistry.get(release.role);
          if (!role || role.id !== release.role) {
            throw new Error(`Agent '${id}@${version}' references unknown canonical role '${release.role}'`);
          }
          resolveEffectiveAgentRuntime({
            role,
            agent: release,
            chatExposure: release.chat_exposure ?? 'assistant',
            independent: true,
            subjectId: `${id}@${version}`,
            roleRegistry: this.roleRegistry,
          });
        }
      } catch (err) {
        console.warn(`Skipping unavailable local Agent '${id}' during reload: ${err instanceof Error ? err.message : String(err)}`);
        this.unavailableCatalogIds.add(id);
        continue;
      }
      if (!catalog.releases[catalog.active_version]) throw new Error(`Agent '${id}' active_version is missing`);
      if (catalog.rollout) {
        const candidate = catalog.releases[catalog.rollout.candidate_version];
        if (!candidate || candidate.deprecated || !candidate.enabled) {
          throw new Error(`Agent '${id}' rollout candidate is not eligible`);
        }
      }
    }
    return catalogs;
  }

  private writeCatalogs(catalogs: Map<string, AgentCatalogRecord>): void {
    const agents = Object.fromEntries(Array.from(catalogs.entries()).sort((a, b) => a[0].localeCompare(b[0])));
    const payload = stringifyYaml(AgentRegistryFileV2Schema.parse({ version: AGENT_REGISTRY_VERSION, agents }));
    const parent = path.dirname(this.configPath);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    try {
      const stat = fs.lstatSync(this.configPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Agent registry must be a regular non-symlink file: ${this.configPath}`);
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const temporaryPath = path.join(parent, `.agents.yaml.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      if (fs.existsSync(this.configPath)) {
        const existingStat = fs.lstatSync(this.configPath);
        if (existingStat.isFile() && !existingStat.isSymbolicLink()) {
          const bakPath = `${this.configPath}.bak`;
          fs.writeFileSync(bakPath, fs.readFileSync(this.configPath, "utf8"), { mode: 0o600 });
        }
      }
      fs.renameSync(temporaryPath, this.configPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* best-effort temporary file cleanup */ }
      throw error;
    }
  }

  private buildEntry(
    definition: AgentDefinition | AgentReleaseDefinition,
    source: AgentRegistryEntry['source'],
    metadata: {
      activeVersion?: string;
      rollout?: AgentRolloutPolicy | null;
      hasLocalOverride?: boolean;
      nickname?: string;
      avatar?: string;
      chatPinned?: boolean;
    } = {},
  ): AgentRegistryEntry {
    const role = this.roleRegistry.get(definition.role);
    if (!role || role.id !== definition.role) {
      throw new Error(`Agent '${definition.id}' references unknown canonical role '${definition.role}'`);
    }
    let compatibilityReason: string | null = null;
    if (definition.compatibility.platforms.length > 0 &&
        !definition.compatibility.platforms.includes(this.runtime.platform as 'linux' | 'darwin' | 'win32')) {
      compatibilityReason = `unsupported_platform:${this.runtime.platform}`;
    } else if (definition.compatibility.architectures.length > 0 &&
        !definition.compatibility.architectures.includes(this.runtime.architecture)) {
      compatibilityReason = `unsupported_architecture:${this.runtime.architecture}`;
    }
    const roleEnabled = role.enabled && role.groupEnabled;
    const compatible = compatibilityReason === null;
    const deprecated = 'deprecated' in definition ? definition.deprecated : false;
    const chatExposure = definition.chat_exposure ?? (source === 'local_registry' ? 'assistant' : 'subagent');
    const displayName = computeAgentDisplayName({
      id: definition.id,
      nickname: metadata.nickname ?? null,
      description: definition.description,
      chat_exposure: chatExposure,
    });
    return {
      ...definition,
      ...(metadata.nickname ? { nickname: metadata.nickname } : {}),
      ...(metadata.avatar ? { avatar: metadata.avatar } : {}),
      chat_pinned: metadata.chatPinned !== false,
      ...(metadata.chatPinned === true ? { chat_pinned_explicit: true } : {}),
      display_name: displayName,
      name: displayName,
      chat_exposure: chatExposure,
      source,
      role_enabled: roleEnabled,
      compatible,
      compatibility_reason: compatibilityReason,
      effective_enabled: definition.enabled && roleEnabled && compatible && !deprecated,
      ...(metadata.activeVersion ? { active_version: metadata.activeVersion } : {}),
      deprecated,
      rollout_candidate: metadata.rollout?.candidate_version === definition.version,
      rollout_strategy: metadata.rollout ? metadata.rollout.strategy : null,
      rollout_percentage: metadata.rollout?.strategy === 'percentage' ? metadata.rollout.percentage : null,
      has_local_override: metadata.hasLocalOverride ?? false,
    };
  }

  private computeBaseSystemDefinition(id: string): { definition: AgentDefinition; source: AgentRegistryEntry['source'] } | null {
    if (id === 'general-assistant') {
      const allEnabled = this.roleRegistry.listAll({ enabledOnly: true });
      const preferred = this.roleRegistry.get('general/researcher');
      const chosen =
        preferred && preferred.enabled && preferred.groupEnabled
          ? preferred
          : allEnabled.filter((r) => r.group === 'general').sort((a, b) => a.id.localeCompare(b.id))[0] ?? allEnabled[0];
      if (!chosen) return null;
      return {
        source: 'builtin_role',
        definition: AgentDefinitionSchema.parse({
          id: 'general-assistant',
          version: '1.0.0',
          owner: 'kestreldock',
          role: chosen.id,
          enabled: true,
          description: '通用助手（日常对话）',
          chat_exposure: 'assistant',
          compatibility: {},
          max_turns: 20,
          extra_tools: ['office_read', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx'],
        }),
      };
    }
    if (id === 'coding-assistant') {
      const role = this.roleRegistry.get('coding/scout');
      if (!role || role.id !== 'coding/scout' || !role.enabled || !role.groupEnabled) {
        return null;
      }
      return {
        source: 'builtin_role',
        definition: AgentDefinitionSchema.parse({
          id: 'coding-assistant',
          version: '1.0.0',
          owner: 'kestreldock',
          role: 'coding/scout',
          enabled: true,
          description: '编程助手（代码阅读、评审、排障与修改建议）',
          chat_exposure: 'assistant',
          compatibility: {},
          max_turns: 20,
          memory_namespace: 'coding_assistant',
          skills: ['coding/code-review', 'coding/root-cause-debug'],
        }),
      };
    }
    if (id === 'office-assistant') {
      const role = this.roleRegistry.get('office/doc_assistant');
      if (!role || role.id !== 'office/doc_assistant' || !role.enabled || !role.groupEnabled) {
        return null;
      }
      return {
        source: 'builtin_role',
        definition: AgentDefinitionSchema.parse({
          id: 'office-assistant',
          version: '1.0.0',
          owner: 'kestreldock',
          role: 'office/doc_assistant',
          enabled: true,
          description: '文档与数据助手（Word/Excel/PPT 生成、写作润色与表格分析）',
          chat_exposure: 'assistant',
          compatibility: {},
          max_turns: 16,
          memory_namespace: 'office_assistant',
          extra_tools: ['office_read', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx'],
          skills: [
            'office/word-docs',
            'office/spreadsheet-modeling',
            'office/presentation-design',
            'writing/structured-brief',
          ],
        }),
      };
    }
    if (id === 'ops-assistant') {
      const role = this.roleRegistry.get('ops/operator');
      if (!role || role.id !== 'ops/operator') {
        console.warn('System Agent ops-assistant unavailable: canonical role ops/operator is missing');
        return null;
      }
      if (!role.enabled || !role.groupEnabled) {
        console.warn('System Agent ops-assistant unavailable: ops/operator role or its group is disabled');
        return null;
      }
      return {
        source: 'builtin_role',
        definition: AgentDefinitionSchema.parse({
          id: 'ops-assistant',
          version: '1.0.0',
          owner: 'kestreldock',
          role: 'ops/operator',
          enabled: true,
          description: 'KDK 网络运维管家（巡检、诊断与受控维护）',
          chat_exposure: 'assistant',
          compatibility: {},
          max_turns: 20,
          memory_namespace: 'ops_assistant',
          delegation_enabled: false,
          allowed_workflows: [
            'ops.fleet-patrol',
            'ops.hub-guardian',
            'ops.node-remediate',
            'ops.release-rollout-supervisor',
            'ops.system-hygiene',
            'ops.host-change',
          ],
          mcp_tools: [],
        }),
      };
    }
    const sep = id.indexOf(':');
    const roleId = sep >= 0 ? id.slice(sep + 1) : '';
    const role = this.roleRegistry.get(roleId);
    if (!role || role.id !== roleId) return null;
    const isUserRole = id.startsWith('role:');
    return {
      source: isUserRole ? 'role_alias' : 'builtin_role',
      definition: AgentDefinitionSchema.parse({
        id,
        version: '1.0.0',
        owner: role.source === 'builtin' ? 'kestreldock' : 'local',
        role: role.id,
        enabled: true,
        description: role.description,
        chat_exposure: 'subagent',
        compatibility: {},
      }),
    };
  }

  private mergeOverlayFields(base: AgentDefinition, overlay: Record<string, unknown>): AgentDefinition {
    const merged: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(overlay)) {
      if (k === 'hidden' || k === 'nickname' || k === 'avatar' || k === 'chat_pinned' || v === undefined) continue;
      merged[k] = v;
    }
    merged['id'] = base.id;
    merged['role'] = base.role;
    merged['chat_exposure'] = base.chat_exposure ?? 'subagent';
    assertModelOverridePair(merged as { model_backend?: string | null; model_id?: string | null });
    return AgentDefinitionSchema.parse(merged);
  }

  public reload(roleRegistry: RoleRegistry = this.roleRegistry): void {
    this.roleRegistry = roleRegistry;
    const next = new Map<string, AgentRegistryEntry>();
    const catalogs = new Map<string, AgentCatalogRecord>();
    const tombstoned = new Set<string>();
    const overlays = this.readOverlays();
    try {
      for (const role of roleRegistry.listAll()) {
        const isUserRole = role.source === 'user';
        const id = `${isUserRole ? 'role' : 'builtin'}:${role.id}`;
        const base = this.computeBaseSystemDefinition(id);
        if (!base) continue;
        const ov = overlays[id];
        if (ov?.hidden === true) {
          tombstoned.add(id);
          continue;
        }
        let definition = base.definition;
        let applied = false;
        if (ov) {
          try {
            const candidate = this.mergeOverlayFields(base.definition, ov);
            resolveEffectiveAgentRuntime({
              role,
              agent: candidate,
              chatExposure: 'subagent',
              independent: true,
              subjectId: id,
              roleRegistry: this.roleRegistry,
              validateMcpBindings: this.runtime.validateMcpBindings,
            });
            definition = candidate;
            applied = true;
          } catch (err) {
            console.warn(`Ignoring invalid overlay for '${id}' on reload: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        next.set(id, this.buildEntry(definition, base.source, {
          activeVersion: '1.0.0',
          hasLocalOverride: applied && hasRuntimeOverlayFields(ov),
          ...(ov?.nickname ? { nickname: ov.nickname } : {}),
          ...(ov?.avatar ? { avatar: ov.avatar } : {}),
          chatPinned: ov?.chat_pinned,
        }));
      }
      for (const sysId of BUILTIN_SYSTEM_ASSISTANT_IDS) {
        const sysBase = this.computeBaseSystemDefinition(sysId);
        if (!sysBase) continue;
        const sysOv = overlays[sysId];
        let sysDef = sysBase.definition;
        let sysApplied = false;
        if (sysOv) {
          try {
            const candidate = this.mergeOverlayFields(sysBase.definition, sysOv);
            const sysRole = this.roleRegistry.get(candidate.role);
            if (!sysRole) throw new Error(`${sysId} role missing`);
            resolveEffectiveAgentRuntime({
              role: sysRole,
              agent: candidate,
              chatExposure: 'assistant',
              independent: true,
              subjectId: sysId,
              roleRegistry: this.roleRegistry,
              validateMcpBindings: this.runtime.validateMcpBindings,
            });
            sysDef = candidate;
            sysApplied = true;
          } catch (err) {
            console.warn(`Ignoring invalid ${sysId} overlay on reload: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        next.set(sysDef.id, this.buildEntry(sysDef, 'builtin_role', {
          activeVersion: '1.0.0',
          hasLocalOverride: sysApplied && hasRuntimeOverlayFields(sysOv),
          ...(sysOv?.nickname ? { nickname: sysOv.nickname } : {}),
          ...(sysOv?.avatar ? { avatar: sysOv.avatar } : {}),
          chatPinned: sysOv?.chat_pinned,
        }));
      }
      for (const [id, catalog] of this.readLocalCatalogs()) {
        if (next.has(id)) throw new Error(`Agent ID '${id}' conflicts with a built-in Agent`);
        catalogs.set(id, catalog);
        if (this.unavailableCatalogIds.has(id)) continue;
        try {
          const active = catalog.releases[catalog.active_version];
          if (!active) throw new Error(`Agent '${id}' active release is missing`);
          const localIdOv = overlays[id];
          next.set(id, this.buildEntry(active, 'local_registry', {
            activeVersion: catalog.active_version,
            rollout: catalog.rollout,
            ...(localIdOv?.nickname ? { nickname: localIdOv.nickname } : {}),
            ...(localIdOv?.avatar ? { avatar: localIdOv.avatar } : {}),
            chatPinned: localIdOv?.chat_pinned,
          }));
        } catch (err) {
          console.warn(`Skipping local Agent '${id}' on reload: ${err instanceof Error ? err.message : String(err)}`);
          next.delete(id);
        }
      }
      this.entries = next;
      this.catalogs = catalogs;
      this.tombstonedIds = tombstoned;
    } catch (error) {
      this.entries = new Map();
      this.catalogs = new Map();
      this.tombstonedIds = new Set();
      throw error;
    }
  }

  private cloneEntry(entry: AgentRegistryEntry): AgentRegistryEntry {
    return {
      ...entry,
      compatibility: {
        platforms: [...entry.compatibility.platforms],
        architectures: [...entry.compatibility.architectures],
      },
    };
  }

  private exactCustomVersion(id: string, version: string): AgentReleaseDefinition | undefined {
    return this.catalogs.get(id)?.releases[version];
  }

  public listAgents(options: AgentRegistryListOptions = {}): AgentRegistryEntry[] {
    let entries = Array.from(this.entries.values()).sort((a, b) => a.id.localeCompare(b.id));
    if (options.enabledOnly) {
      entries = entries.filter((entry) => entry.effective_enabled);
    }
    if (options.explicitOnly) {
      entries = entries.filter((entry) => entry.source === 'local_registry');
    }
    return entries.map((entry) => this.cloneEntry(entry));
  }

  public setEphemeralAgentResolver(resolver?: (id: string) => AgentRegistryEntry | undefined): void {
    this.ephemeralAgentResolver = resolver;
  }

  public getAgent(id: string): AgentRegistryEntry | undefined {
    const entry = this.entries.get(id);
    if (entry) return this.cloneEntry(entry);
    if (this.ephemeralAgentResolver) {
      const ephemeral = this.ephemeralAgentResolver(id);
      if (ephemeral) return this.cloneEntry(ephemeral);
    }
    return undefined;
  }

  public getAgentVersion(id: string, version: string): AgentRegistryEntry | undefined {
    const builtin = this.entries.get(id);
    if (builtin && (builtin.source === 'builtin_role' || builtin.source === 'role_alias')) {
      return version === '1.0.0' ? this.cloneEntry(builtin) : undefined;
    }
    if (!this.catalogs.has(id) && this.ephemeralAgentResolver) {
      return version === '1.0.0' ? this.getAgent(id) : undefined;
    }
    const catalog = this.catalogs.get(id);
    const release = catalog?.releases[version];
    if (!release || !catalog) return undefined;
    const versionIdOv = this.readOverlays()[id];
    return this.cloneEntry(this.buildEntry(release, 'local_registry', {
      activeVersion: catalog.active_version,
      rollout: catalog.rollout,
      ...(versionIdOv?.nickname ? { nickname: versionIdOv.nickname } : {}),
      ...(versionIdOv?.avatar ? { avatar: versionIdOv.avatar } : {}),
    }));
  }

  public resolveAgentForDispatch(
    id: string,
    options: { assignmentKey?: string; initiatorId?: string | null; requestedVersion?: string } = {},
  ): AgentRegistryEntry | undefined {
    if (options.requestedVersion) return this.getAgentVersion(id, options.requestedVersion);
    const catalog = this.catalogs.get(id);
    if (!catalog) return this.getAgent(id);
    let version = catalog.active_version;
    const rollout = catalog.rollout;
    if (rollout) {
      let useCandidate = false;
      if (rollout.strategy === 'allowlist') {
        useCandidate = Boolean(options.initiatorId && rollout.initiator_ids.includes(options.initiatorId));
      } else if (options.assignmentKey) {
        const digest = createHash('sha256')
          .update(`${id}|${rollout.candidate_version}|${rollout.salt}|${options.assignmentKey}`)
          .digest('hex');
        const bucket = Number.parseInt(digest.slice(0, 8), 16) % 100;
        useCandidate = bucket < rollout.percentage;
      }
      if (useCandidate) version = rollout.candidate_version;
    }
    return this.getAgentVersion(id, version);
  }

  public getAgentRolloutPolicy(id: string): AgentRolloutPolicy | null | undefined {
    const catalog = this.catalogs.get(id);
    if (!catalog) return undefined;
    return catalog.rollout ? { ...catalog.rollout } : null;
  }

  public listAgentVersions(id: string): AgentVersionView[] {
    const builtin = this.entries.get(id);
    if (builtin && (builtin.source === 'builtin_role' || builtin.source === 'role_alias')) {
      return [{
        agent_id: id, version: '1.0.0', role: builtin.role, active: true,
        deprecated: false, enabled: builtin.enabled, compatible: builtin.compatible,
        compatibility_reason: builtin.compatibility_reason, rollout_candidate: false, rollout_strategy: null,
        deprecation_note: null, owner: builtin.owner,
      }];
    }
    const catalog = this.catalogs.get(id);
    if (!catalog) return [];
    return Object.keys(catalog.releases).sort((a, b) => a.localeCompare(b)).map((version) => {
      const release = catalog.releases[version]!;
      const entry = this.buildEntry(release, 'local_registry', { activeVersion: catalog.active_version, rollout: catalog.rollout });
      return {
        agent_id: id,
        version,
        role: release.role,
        active: catalog.active_version === version,
        deprecated: release.deprecated,
        enabled: release.enabled,
        compatible: entry.compatible,
        compatibility_reason: entry.compatibility_reason,
        rollout_candidate: catalog.rollout?.candidate_version === version,
        rollout_strategy: catalog.rollout && catalog.rollout.candidate_version === version ? catalog.rollout.strategy : null,
        deprecation_note: release.deprecation_note ?? null,
        owner: release.owner,
      };
    });
  }

  private commitCatalogs(next: Map<string, AgentCatalogRecord>): void {
    this.writeCatalogs(next);
    this.reload();
  }

  public registerAgent(input: unknown): AgentRegistryEntry {
    const definition = AgentDefinitionSchema.parse(input);
    assertModelOverridePair(definition);
    if (definition.id.startsWith('builtin:') || definition.id.startsWith('role:')) {
      throw new Error(`Agent ID '${definition.id}' uses a reserved namespace`);
    }
    if (this.entries.has(definition.id) || this.catalogs.has(definition.id)) {
      throw new Error(`Agent '${definition.id}' already exists`);
    }
    const role = this.roleRegistry.get(definition.role);
    if (!role || role.id !== definition.role) {
      throw new Error(`Agent '${definition.id}' references unknown canonical role '${definition.role}'`);
    }
    resolveEffectiveAgentRuntime({
      role,
      agent: definition,
      chatExposure: definition.chat_exposure ?? 'assistant',
      independent: true,
      subjectId: definition.id,
      roleRegistry: this.roleRegistry,
      strictCapabilityCeiling: true,
      validateMcpBindings: this.runtime.validateMcpBindings,
    });
    const next = new Map(this.catalogs);
    next.set(definition.id, {
      active_version: definition.version,
      releases: {
        [definition.version]: AgentReleaseSchema.parse({ ...definition, deprecated: false, deprecation_note: null }),
      },
      rollout: null,
    });
    this.commitCatalogs(next);
    const registered = this.getAgent(definition.id);
    if (!registered) throw new Error(`Agent '${definition.id}' was not visible after registry reload`);
    return registered;
  }

  /**
   * Direct create-or-update for personal/small-team workflows without requiring
   * immutable SemVer bumps or separate activation calls.
   */
  public upsertAgentOverlay(id: string, patch: unknown): AgentRegistryEntry | null {
    if (!isSystemOverlayAgentId(id)) {
      const localKeys = patch && typeof patch === 'object' && !Array.isArray(patch)
        ? Object.keys(patch as Record<string, unknown>)
        : [];
      if (localKeys.every((k) => k === 'nickname' || k === 'avatar' || k === 'chat_pinned')) {
        const p = (patch ?? {}) as { nickname?: string | null; avatar?: string | null; chat_pinned?: boolean | null };
        if ('chat_pinned' in p) {
          if (p.chat_pinned !== null && p.chat_pinned !== undefined && typeof p.chat_pinned !== 'boolean') {
            throw new Error('chat_pinned must be a boolean or null');
          }
          const overlays = this.readOverlays();
          const nextEntry: Record<string, unknown> = { ...(overlays[id] ?? {}) };
          if (p.chat_pinned === null || p.chat_pinned === undefined) delete nextEntry['chat_pinned'];
          else nextEntry['chat_pinned'] = p.chat_pinned;
          const nextOverlays = { ...overlays };
          if (Object.keys(nextEntry).length === 0) delete nextOverlays[id];
          else nextOverlays[id] = AgentOverlayEntrySchema.parse(nextEntry);
          this.writeOverlays(nextOverlays);
          this.reload();
        }
        if ('nickname' in p || 'avatar' in p) {
          return this.updateAgentIdentity(id, {
            ...(p.nickname !== undefined ? { nickname: p.nickname } : {}),
            ...(p.avatar !== undefined ? { avatar: p.avatar } : {}),
          });
        }
        const updated = this.getAgent(id);
        if (!updated) throw new Error(`Agent '${id}' not found`);
        return updated;
      }
      throw new Error(`Local Agent '${id}' overlay only supports nickname, avatar and chat_pinned (identity/sidebar overlay), not runtime or hidden keys`);
    }
    const normalizedPatch = patch && typeof patch === 'object' && !Array.isArray(patch)
      ? { ...(patch as Record<string, unknown>) }
      : patch;
    if (normalizedPatch && typeof normalizedPatch === 'object' && (normalizedPatch as Record<string, unknown>)['preferred_worker'] === '') {
      (normalizedPatch as Record<string, unknown>)['preferred_worker'] = null;
    }
    const cleanPatch = AgentOverlayPatchSchema.parse(normalizedPatch);
    if (isProtectedSystemAssistantId(id) && cleanPatch.hidden === true) {
      const err = new Error(`${id} cannot be deleted or hidden`) as Error & { code?: string };
      err.code = 'builtin_general_assistant_protected';
      throw err;
    }
    const overlays = this.readOverlays();
    const nextEntry: Record<string, unknown> = { ...(overlays[id] ?? {}) };
    for (const [k, v] of Object.entries(cleanPatch)) {
      if (v === undefined) continue;
      if (
        v === null ||
        ((k === 'soul' || k === 'persona_overlay' || k === 'memory_namespace' || k === 'nickname' || k === 'avatar') && v === '')
      ) {
        delete nextEntry[k];
      } else {
        if (k === 'nickname') validateNickname(v);
        if (k === 'avatar') validateAvatarValue(v);
        nextEntry[k] = v;
      }
    }
    if (isProtectedSystemAssistantId(id)) delete nextEntry['hidden'];
    const base = this.computeBaseSystemDefinition(id);
    if (!base && cleanPatch.hidden !== true) {
      throw new Error(`System Agent '${id}' base role is not available`);
    }
    if (cleanPatch.hidden !== true && base && hasRuntimeOverlayFields(cleanPatch)) {
      const merged = this.mergeOverlayFields(base.definition, nextEntry);
      const role = this.roleRegistry.get(merged.role);
      if (!role) throw new Error(`Agent '${id}' references unknown canonical role '${merged.role}'`);
      resolveEffectiveAgentRuntime({
        role,
        agent: merged,
        chatExposure: merged.chat_exposure ?? 'subagent',
        independent: true,
        subjectId: id,
        roleRegistry: this.roleRegistry,
        strictCapabilityCeiling: true,
        relaxedFields: [
          ...('mcp_tools' in cleanPatch || 'data_policy' in cleanPatch ? [] : (['mcp_tools'] as const)),
          ...(!('skills' in cleanPatch) && !('tools' in cleanPatch) && !('extra_tools' in cleanPatch)
            ? (['skills'] as const)
            : []),
          ...(!('extra_tools' in cleanPatch) && !('tools' in cleanPatch) ? (['extra_tools'] as const) : []),
        ],
        validateMcpBindings: this.runtime.validateMcpBindings,
      });
    }
    if (Object.keys(nextEntry).length === 0) delete overlays[id];
    else overlays[id] = AgentOverlayEntrySchema.parse(nextEntry);
    this.writeOverlays(overlays);
    this.reload();
    return this.getAgent(id) ?? null;
  }

  public updateAgentIdentity(
    id: string,
    patch: { nickname?: string | null; avatar?: string | null },
  ): AgentRegistryEntry {
    if (!this.getAgent(id)) throw new Error(`Agent '${id}' not found`);
    const overlays = this.readOverlays();
    const nextEntry: Record<string, unknown> = { ...(overlays[id] ?? {}) };
    if ('nickname' in patch) {
      const nn = validateNickname(patch.nickname);
      if (nn) nextEntry['nickname'] = nn;
      else delete nextEntry['nickname'];
    }
    if ('avatar' in patch) {
      const av = validateAvatarValue(patch.avatar);
      if (av) nextEntry['avatar'] = av;
      else delete nextEntry['avatar'];
    }
    const nextOverlays = { ...overlays };
    if (Object.keys(nextEntry).length === 0) delete nextOverlays[id];
    else nextOverlays[id] = AgentOverlayEntrySchema.parse(nextEntry);
    this.writeOverlays(nextOverlays);
    this.reload();
    const updated = this.getAgent(id);
    if (!updated) throw new Error(`Agent '${id}' not visible after identity update`);
    return updated;
  }

  public updateAgentPersona(id: string, patch: Record<string, unknown>): AgentRegistryEntry {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Persona patch must be a JSON object');
    }
    const runtimeKeys = [
      'soul', 'persona_overlay', 'skills', 'tools', 'extra_tools', 'mcp_tools',
      'data_policy', 'reasoning_style', 'model_tier', 'focus_bias',
    ] as const;
    const allowed = new Set<string>(['nickname', 'avatar', 'chat_pinned', 'description', ...runtimeKeys]);
    for (const k of Object.keys(patch)) {
      if (!allowed.has(k)) throw new Error(`Unknown persona field '${k}'`);
    }
    if (
      'data_policy' in patch &&
      patch['data_policy'] !== null &&
      patch['data_policy'] !== undefined &&
      patch['data_policy'] !== 'local_only' &&
      patch['data_policy'] !== 'cloud_allowed'
    ) {
      throw new Error('data_policy must be "local_only", "cloud_allowed", or null');
    }
    if (!this.getAgent(id)) throw new Error(`Agent '${id}' not found`);

    const canon = (k: string, v: unknown): string => {
      if (v === undefined || v === null || v === '') return 'undef';
      if (k === 'soul' || k === 'persona_overlay') return typeof v === 'string' && v.trim() ? v.trim() : 'undef';
      if ((k === 'skills' || k === 'focus_bias') && Array.isArray(v) && v.length === 0) return 'undef';
      if (k === 'mcp_tools') {
        if (!Array.isArray(v)) return JSON.stringify(v);
        const rows = v
          .map((r) => ({
            server: String((r as { server?: unknown })?.server ?? ''),
            allow: Array.from(new Set(((r as { allow?: unknown[] })?.allow ?? []).map((x) => String(x)))).sort(),
          }))
          .sort((a, b) => a.server.localeCompare(b.server));
        return JSON.stringify(rows);
      }
      if (Array.isArray(v)) return JSON.stringify(Array.from(new Set(v.map((x) => String(x)))).sort());
      return JSON.stringify(v);
    };
    const currentDef: Record<string, unknown> = isSystemOverlayAgentId(id)
      ? (() => {
          const base = this.computeBaseSystemDefinition(id);
          return base ? (this.mergeOverlayFields(base.definition, this.readOverlays()[id] ?? {}) as unknown as Record<string, unknown>) : {};
        })()
      : ((this.catalogs.get(id)?.releases[this.catalogs.get(id)!.active_version] ?? {}) as unknown as Record<string, unknown>);
    const isUnchanged = (k: string): boolean => k in patch && canon(k, patch[k]) === canon(k, currentDef[k]);
    const isRelaxed = (k: 'skills' | 'mcp_tools' | 'extra_tools'): boolean => {
      if (k === 'mcp_tools') {
        const mcpUntouched = !('mcp_tools' in patch) || isUnchanged('mcp_tools');
        const dpUntouched = !('data_policy' in patch) || isUnchanged('data_policy');
        return mcpUntouched && dpUntouched;
      }
      const toolsUntouched = !('tools' in patch) || isUnchanged('tools');
      const extraUntouched = !('extra_tools' in patch) || isUnchanged('extra_tools');
      if (k === 'skills') return (!('skills' in patch) && toolsUntouched && extraUntouched) || (isUnchanged('skills') && toolsUntouched && extraUntouched);
      return (!('extra_tools' in patch) && toolsUntouched) || (isUnchanged('extra_tools') && toolsUntouched);
    };
    const relaxedFields: Array<'skills' | 'mcp_tools' | 'extra_tools'> = [
      ...(isRelaxed('mcp_tools') ? (['mcp_tools'] as const) : []),
      ...(isRelaxed('skills') ? (['skills'] as const) : []),
      ...(isRelaxed('extra_tools') ? (['extra_tools'] as const) : []),
    ];

    const applyRuntimeToRecord = (rec: Record<string, unknown>): void => {
      for (const k of runtimeKeys) {
        if (!(k in patch) || isUnchanged(k)) continue;
        const v = patch[k];
        if (v === null || ((k === 'soul' || k === 'persona_overlay') && typeof v === 'string' && v.trim() === '')) {
          delete rec[k];
          continue;
        }
        if ((k === 'skills' || k === 'focus_bias') && Array.isArray(v) && v.length === 0) {
          delete rec[k];
          continue;
        }
        rec[k] = v;
      }
    };

    const overlays = this.readOverlays();
    const nextOverlays: Record<string, StoredAgentOverlay> = { ...overlays };
    const currentOv: Record<string, unknown> = { ...(overlays[id] ?? {}) };
    if ('nickname' in patch) {
      const nn = validateNickname(patch.nickname);
      if (nn) currentOv['nickname'] = nn;
      else delete currentOv['nickname'];
    }
    if ('avatar' in patch) {
      const av = validateAvatarValue(patch.avatar);
      if (av) currentOv['avatar'] = av;
      else delete currentOv['avatar'];
    }
    if ('chat_pinned' in patch) {
      if (patch['chat_pinned'] !== null && patch['chat_pinned'] !== undefined && typeof patch['chat_pinned'] !== 'boolean') {
        throw new Error('chat_pinned must be a boolean or null');
      }
      if (patch['chat_pinned'] === null || patch['chat_pinned'] === undefined) delete currentOv['chat_pinned'];
      else currentOv['chat_pinned'] = patch['chat_pinned'];
    }

    let nextCatalogs: Map<string, AgentCatalogRecord> | null = null;
    if (isSystemOverlayAgentId(id)) {
      const base = this.computeBaseSystemDefinition(id);
      if (!base) throw new Error(`System Agent '${id}' base role is not available`);
      applyRuntimeToRecord(currentOv);
      if ('description' in patch) currentOv['description'] = String(patch.description ?? '').trim();
      const parsedOv = AgentOverlayEntrySchema.parse(currentOv);
      const candidate = this.mergeOverlayFields(base.definition, parsedOv);
      const role = this.roleRegistry.get(candidate.role);
      if (!role) throw new Error(`Agent '${id}' references unknown canonical role '${candidate.role}'`);
      resolveEffectiveAgentRuntime({
        role,
        agent: candidate,
        chatExposure: candidate.chat_exposure ?? (isBuiltinSystemAssistantId(id) ? 'assistant' : 'subagent'),
        independent: true,
        subjectId: id,
        roleRegistry: this.roleRegistry,
        strictCapabilityCeiling: true,
        relaxedFields,
        validateMcpBindings: this.runtime.validateMcpBindings,
      });
      if (Object.keys(parsedOv).length === 0) delete nextOverlays[id];
      else nextOverlays[id] = parsedOv;
    } else {
      const catalog = this.catalogs.get(id);
      const active = catalog?.releases[catalog.active_version];
      if (!catalog || !active) throw new Error(`Local Agent '${id}' has no active release`);
      const { deprecated: _dep, deprecation_note: _dn, ...releaseFields } = active;
      const mergedRec: Record<string, unknown> = { ...releaseFields };
      if ('description' in patch) mergedRec['description'] = String(patch.description ?? '').trim();
      applyRuntimeToRecord(mergedRec);
      const candidate = AgentDefinitionSchema.parse(mergedRec);
      const role = this.roleRegistry.get(candidate.role);
      if (!role) throw new Error(`Agent '${id}' references unknown canonical role '${candidate.role}'`);
      resolveEffectiveAgentRuntime({
        role,
        agent: candidate,
        chatExposure: candidate.chat_exposure ?? 'assistant',
        independent: true,
        subjectId: id,
        roleRegistry: this.roleRegistry,
        strictCapabilityCeiling: true,
        relaxedFields,
        validateMcpBindings: this.runtime.validateMcpBindings,
      });
      const nextRelease = AgentReleaseSchema.parse({
        ...candidate,
        deprecated: active.deprecated,
        deprecation_note: active.deprecation_note,
      });
      nextCatalogs = new Map(this.catalogs);
      nextCatalogs.set(id, {
        active_version: catalog.active_version,
        releases: { ...catalog.releases, [active.version]: nextRelease },
        rollout: catalog.rollout,
      });
      if (Object.keys(currentOv).length === 0) delete nextOverlays[id];
      else nextOverlays[id] = AgentOverlayEntrySchema.parse(currentOv);
    }

    // All validation passed above; now write overlay(s) before catalog commit so its reload sees both.
    const overlaysChanged = JSON.stringify(nextOverlays) !== JSON.stringify(overlays);
    if (overlaysChanged || (nextCatalogs === null && Object.keys(currentOv).length > 0)) {
      this.writeOverlays(nextOverlays);
    }
    if (nextCatalogs) {
      this.commitCatalogs(nextCatalogs);
    } else if (overlaysChanged) {
      this.reload();
    }
    const result = this.getAgent(id);
    if (!result) throw new Error(`Agent '${id}' not visible after persona update`);
    return result;
  }

  public resetAgentOverride(id: string): { reset: boolean; id: string } {
    if (!isSystemOverlayAgentId(id)) {
      throw new Error(`Agent '${id}' is a local registry Agent and has no system override`);
    }
    const overlays = this.readOverlays();
    const had = id in overlays;
    delete overlays[id];
    this.writeOverlays(overlays);
    this.reload();
    return { reset: had, id };
  }

  public getTombstonedAgentIds(): string[] {
    return Array.from(this.tombstonedIds).sort();
  }

  public getEffectiveAgentDefinition(
    id: string,
  ): { definition: AgentDefinition; source: AgentRegistryEntry['source']; has_local_override: boolean } | null {
    const entry = this.getAgent(id);
    if (!entry) return null;
    return {
      definition: AgentDefinitionSchema.strip().parse(entry),
      source: entry.source,
      has_local_override: entry.has_local_override ?? false,
    };
  }

  private readOverlays(): Record<string, StoredAgentOverlay> {
    if (!fs.existsSync(this.runtime.overlaysPath)) return {};
    try {
      const raw = parseYaml(fs.readFileSync(this.runtime.overlaysPath, 'utf8')) as unknown;
      const outer = z.object({ version: z.literal(1), overlays: z.record(z.string(), z.unknown()).default({}) }).strict().safeParse(raw ?? { version: 1, overlays: {} });
      if (!outer.success) {
        console.warn(`Ignoring invalid Agent overlays file: ${outer.error.message}`);
        return {};
      }
      const result: Record<string, StoredAgentOverlay> = {};
      for (const [id, value] of Object.entries(outer.data.overlays)) {
        const parsed = AgentOverlayEntrySchema.safeParse(value);
        if (!parsed.success) {
          console.warn(`Skipping invalid Agent overlay for '${id}': ${parsed.error.message}`);
          continue;
        }
        result[id] = parsed.data;
      }
      return result;
    } catch (error) {
      console.warn(`Failed to read Agent overlays: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private writeOverlays(overlays: Record<string, StoredAgentOverlay>): void {
    const parsed = AgentOverlayFileSchema.parse({ version: 1, overlays });
    const parent = path.dirname(this.runtime.overlaysPath);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.runtime.overlaysPath}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmpPath, stringifyYaml(parsed), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.runtime.overlaysPath);
    } catch (error) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw error;
    }
  }

  public upsertAgent(input: {
    id: string;
    role?: string;
    version?: string;
    owner?: string;
    enabled?: boolean;
    description?: string;
    compatibility?: { platforms?: ("linux" | "darwin" | "win32")[]; architectures?: string[] };
    preferred_worker?: string;
    network_scope?: "local_only" | "any" | null;
    mcp_tools?: RoleMcpToolBinding[] | null;
    skills?: string[] | null;
    persona_overlay?: string | null;
    reasoning_style?: AgentReasoningStyle | null;
    model_tier?: AgentModelTier | null;
    focus_bias?: string[];
    memory_namespace?: string | null;
    allowed_workflows?: string[] | null;
    chat_exposure?: 'assistant' | 'subagent' | null;
    soul?: string | null;
    delegation_enabled?: boolean | null;
    allowed_subagents?: string[] | null;
    data_policy?: 'local_only' | 'cloud_allowed' | null;
    model_backend?: string | null;
    model_id?: string | null;
    extra_tools?: string[] | null;
    tools?: string[] | null;
    nickname?: string | null;
    avatar?: string | null;
    max_turns?: number | null;
    subagent_policy?: 'auto_review' | 'always_ask' | 'auto_all' | null;
    permission_profile?: PermissionProfileId | null;
    federation_exposure?: 'off' | 'metadata_only' | 'callable' | null;
    federation_allowed_callers?: string[] | null;
    federation_max_concurrent?: number | null;
    chat_pinned?: boolean | null;
  }): AgentRegistryEntry {
    if (input.nickname !== undefined) validateNickname(input.nickname);
    if (input.avatar !== undefined) validateAvatarValue(input.avatar);
    if (isSystemOverlayAgentId(input.id)) {
      const patch: Record<string, unknown> = {};
      for (const key of [
        'enabled', 'description', 'preferred_worker', 'network_scope', 'mcp_tools', 'skills',
        'persona_overlay', 'memory_namespace', 'allowed_workflows', 'reasoning_style',
        'model_tier', 'focus_bias', 'soul', 'delegation_enabled', 'allowed_subagents', 'data_policy',
        'model_backend', 'model_id', 'extra_tools', 'tools', 'max_turns', 'subagent_policy', 'permission_profile',
        'nickname', 'avatar', 'federation_exposure', 'federation_allowed_callers', 'federation_max_concurrent',
        'chat_pinned',
      ] as const) {
        if (input[key] !== undefined) patch[key] = input[key];
      }
      const updated = this.upsertAgentOverlay(input.id, patch);
      if (!updated) throw new Error(`System Agent '${input.id}' is not visible after overlay update`);
      return updated;
    }
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(input.id)) throw new Error(`Invalid custom Agent ID '${input.id}'`);
    if (
      (input.nickname !== undefined || input.avatar !== undefined) &&
      Object.keys(input).every((k) => k === 'id' || k === 'nickname' || k === 'avatar')
    ) {
      return this.updateAgentIdentity(input.id, {
        ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
      });
    }
    const existing = this.catalogs.get(input.id);
    const activeExisting = existing ? existing.releases[existing.active_version] : undefined;
    const version = input.version ?? existing?.active_version ?? "1.0.0";
    const owner = input.owner ?? activeExisting?.owner ?? "local";
    const preferredWorker =
      input.preferred_worker !== undefined ? input.preferred_worker : activeExisting?.preferred_worker;
    const networkScope =
      input.network_scope === null
        ? undefined
        : input.network_scope !== undefined
          ? input.network_scope
          : activeExisting?.network_scope;
    const mcpTools =
      input.mcp_tools === null
        ? undefined
        : input.mcp_tools !== undefined
          ? input.mcp_tools
          : activeExisting?.mcp_tools;
    const skills =
      input.skills === null
        ? undefined
        : input.skills !== undefined
          ? Array.from(new Set(input.skills.map((s) => s.trim()).filter(Boolean)))
          : activeExisting?.skills;
    const personaOverlayRaw =
      input.persona_overlay !== undefined ? input.persona_overlay : activeExisting?.persona_overlay;
    const personaOverlay = personaOverlayRaw && personaOverlayRaw.trim() ? personaOverlayRaw : undefined;
    const reasoningStyle =
      input.reasoning_style === null
        ? undefined
        : input.reasoning_style !== undefined
          ? input.reasoning_style
          : activeExisting?.reasoning_style;
    const modelTier =
      input.model_tier === null
        ? undefined
        : input.model_tier !== undefined
          ? input.model_tier
          : activeExisting?.model_tier;
    const focusBias =
      input.focus_bias !== undefined ? input.focus_bias : activeExisting?.focus_bias;
    const memoryNamespaceRaw =
      input.memory_namespace !== undefined ? input.memory_namespace : activeExisting?.memory_namespace;
    const memoryNamespace = memoryNamespaceRaw && memoryNamespaceRaw.trim() ? memoryNamespaceRaw.trim() : undefined;
    const allowedWorkflows =
      input.allowed_workflows === null
        ? undefined
        : input.allowed_workflows !== undefined
          ? Array.from(new Set(input.allowed_workflows.map((w) => w.trim()).filter(Boolean)))
          : activeExisting?.allowed_workflows;
    const chatExposure =
      input.chat_exposure !== undefined ? input.chat_exposure ?? undefined : activeExisting?.chat_exposure;
    const soulRaw = input.soul !== undefined ? input.soul : activeExisting?.soul;
    const soul = soulRaw && soulRaw.trim() ? soulRaw.trim() : undefined;
    const delegationEnabled =
      input.delegation_enabled !== undefined
        ? input.delegation_enabled ?? undefined
        : activeExisting?.delegation_enabled;
    const allowedSubagents =
      input.allowed_subagents !== undefined
        ? input.allowed_subagents === null
          ? undefined
          : Array.from(new Set(input.allowed_subagents.map((s) => s.trim()).filter(Boolean)))
        : activeExisting?.allowed_subagents;
    const dataPolicy =
      input.data_policy !== undefined ? input.data_policy ?? undefined : activeExisting?.data_policy;
    const modelBackend =
      input.model_backend !== undefined ? input.model_backend ?? undefined : activeExisting?.model_backend;
    const modelId =
      input.model_id !== undefined ? input.model_id ?? undefined : activeExisting?.model_id;
    const extraTools =
      input.extra_tools !== undefined
        ? input.extra_tools
          ? Array.from(new Set(input.extra_tools.map((t) => t.trim()).filter(Boolean)))
          : undefined
        : activeExisting?.extra_tools;
    const tools =
      input.tools !== undefined
        ? input.tools === null
          ? undefined
          : Array.from(new Set(input.tools.map((t) => t.trim()).filter(Boolean)))
        : activeExisting?.tools;
    const maxTurns =
      input.max_turns !== undefined ? input.max_turns ?? undefined : activeExisting?.max_turns;
    const subagentPolicy =
      input.subagent_policy !== undefined ? input.subagent_policy ?? undefined : activeExisting?.subagent_policy;
    const permissionProfile =
      input.permission_profile !== undefined ? input.permission_profile ?? undefined : activeExisting?.permission_profile;
    const federationExposure =
      input.federation_exposure !== undefined ? input.federation_exposure ?? undefined : activeExisting?.federation_exposure;
    const federationAllowedCallers =
      input.federation_allowed_callers !== undefined
        ? (input.federation_allowed_callers === null ? undefined : Array.from(new Set(input.federation_allowed_callers.map((s) => s.trim()).filter(Boolean))))
        : activeExisting?.federation_allowed_callers;
    const federationMaxConcurrent =
      input.federation_max_concurrent !== undefined ? input.federation_max_concurrent ?? undefined : activeExisting?.federation_max_concurrent;
    const definition = AgentDefinitionSchema.parse({
      id: input.id,
      version,
      owner,
      role: (input.role ?? '').trim() || activeExisting?.role || '',
      enabled: input.enabled ?? activeExisting?.enabled ?? true,
      description: input.description ?? activeExisting?.description ?? "",
      compatibility: input.compatibility ?? activeExisting?.compatibility ?? {},
      ...(preferredWorker ? { preferred_worker: preferredWorker } : {}),
      ...(networkScope !== undefined ? { network_scope: networkScope } : {}),
      ...(mcpTools !== undefined ? { mcp_tools: mcpTools } : {}),
      ...(skills && skills.length > 0 ? { skills } : {}),
      ...(personaOverlay ? { persona_overlay: personaOverlay } : {}),
      ...(reasoningStyle !== undefined ? { reasoning_style: reasoningStyle } : {}),
      ...(modelTier !== undefined ? { model_tier: modelTier } : {}),
      ...(focusBias && focusBias.length > 0 ? { focus_bias: focusBias } : {}),
      ...(memoryNamespace ? { memory_namespace: memoryNamespace } : {}),
      ...(allowedWorkflows && allowedWorkflows.length > 0 ? { allowed_workflows: allowedWorkflows } : {}),
      ...(chatExposure ? { chat_exposure: chatExposure } : {}),
      ...(soul ? { soul } : {}),
      ...(delegationEnabled !== undefined ? { delegation_enabled: delegationEnabled } : {}),
      ...(allowedSubagents !== undefined ? { allowed_subagents: allowedSubagents } : {}),
      ...(dataPolicy ? { data_policy: dataPolicy } : {}),
      ...(modelBackend !== undefined ? { model_backend: modelBackend } : {}),
      ...(modelId !== undefined ? { model_id: modelId } : {}),
      ...(extraTools !== undefined ? { extra_tools: extraTools } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
      ...(subagentPolicy ? { subagent_policy: subagentPolicy } : {}),
      ...(permissionProfile ? { permission_profile: permissionProfile } : {}),
      ...(federationExposure ? { federation_exposure: federationExposure } : {}),
      ...(federationAllowedCallers && federationAllowedCallers.length > 0 ? { federation_allowed_callers: federationAllowedCallers } : {}),
      ...(federationMaxConcurrent !== undefined ? { federation_max_concurrent: federationMaxConcurrent } : {}),
    });
    assertModelOverridePair(definition);
    const role = this.roleRegistry.get(definition.role);
    if (!role || role.id !== definition.role) {
      throw new Error(`Agent '${definition.id}' references unknown canonical role '${definition.role}'`);
    }
    resolveEffectiveAgentRuntime({
      role,
      agent: definition,
      chatExposure: definition.chat_exposure ?? 'assistant',
      independent: true,
      subjectId: definition.id,
      roleRegistry: this.roleRegistry,
      strictCapabilityCeiling: true,
      relaxedFields: [
        ...(input.mcp_tools !== undefined || input.data_policy !== undefined ? [] : (['mcp_tools'] as const)),
        ...(input.skills !== undefined || input.tools !== undefined || input.extra_tools !== undefined
          ? []
          : (['skills'] as const)),
        ...(input.extra_tools !== undefined || input.tools !== undefined ? [] : (['extra_tools'] as const)),
      ],
      validateMcpBindings: this.runtime.validateMcpBindings,
    });
    const next = new Map(this.catalogs);
    const existingReleases = existing ? { ...existing.releases } : {};
    for (const key of Object.keys(existingReleases)) {
      if (existingReleases[key] && existingReleases[key].owner !== definition.owner) {
        existingReleases[key] = { ...existingReleases[key], owner: definition.owner };
      }
    }
    existingReleases[definition.version] = AgentReleaseSchema.parse({
      ...definition,
      deprecated: false,
      deprecation_note: null,
    });
    next.set(definition.id, {
      active_version: definition.version,
      releases: existingReleases,
      rollout: null,
    });
    this.commitCatalogs(next);
    if (input.chat_pinned !== undefined) {
      this.upsertAgentOverlay(definition.id, { chat_pinned: input.chat_pinned });
    }
    if (input.nickname !== undefined || input.avatar !== undefined) {
      return this.updateAgentIdentity(definition.id, {
        ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
      });
    }
    const updated = this.getAgent(definition.id);
    if (!updated) throw new Error(`Agent '${definition.id}' was not visible after registry reload`);
    return updated;
  }

  public deleteAgent(id: string): { deleted: boolean; id: string; tombstoned?: boolean } {
    const trimmed = id.trim();
    if (!trimmed) {
      throw new Error('Agent ID is required');
    }
    if (isProtectedSystemAssistantId(trimmed)) {
      const err = new Error(`The built-in ${trimmed} cannot be deleted; use restore-default to reset it`) as Error & { code?: string };
      err.code = 'builtin_general_assistant_protected';
      throw err;
    }
    if (isSystemOverlayAgentId(trimmed)) {
      if (!this.entries.has(trimmed) && !this.tombstonedIds.has(trimmed)) {
        return { deleted: false, id: trimmed };
      }
      this.upsertAgentOverlay(trimmed, { hidden: true });
      return { deleted: true, id: trimmed, tombstoned: true };
    }
    if (!this.catalogs.has(trimmed)) {
      return { deleted: false, id: trimmed };
    }
    const next = new Map(this.catalogs);
    next.delete(trimmed);
    this.commitCatalogs(next);
    return { deleted: true, id: trimmed };
  }

  /**
   * Restores the most recent automatic agents.yaml.bak backup and hot-reloads the registry.
   */
  public restoreLastBackup(): { restored: boolean; agentCount: number } {
    const bakPath = `${this.configPath}.bak`;
    if (!fs.existsSync(bakPath)) {
      return { restored: false, agentCount: this.catalogs.size };
    }
    const stat = fs.lstatSync(bakPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Agent backup must be a regular non-symlink file: ${bakPath}`);
    }
    const content = fs.readFileSync(bakPath, "utf8");
    const parent = path.dirname(this.configPath);
    const temporaryPath = path.join(parent, `.agents.yaml.restore.${randomUUID()}.tmp`);
    fs.writeFileSync(temporaryPath, content, { mode: 0o600 });
    fs.renameSync(temporaryPath, this.configPath);
    this.reload();
    return { restored: true, agentCount: this.catalogs.size };
  }

  public registerAgentVersion(id: string, input: unknown): AgentRegistryEntry {
    const definition = AgentDefinitionSchema.parse(input);
    if (definition.id !== id || id.startsWith('builtin:') || id.startsWith('role:')) {
      throw new Error('Agent release ID must match an existing custom Agent ID');
    }
    const catalog = this.catalogs.get(id);
    if (!catalog) throw new Error(`Unknown custom Agent '${id}'`);
    if (catalog.releases[definition.version]) throw new Error(`Agent release '${id}@${definition.version}' already exists and is immutable`);
    const active = catalog.releases[catalog.active_version];
    if (!active || active.owner !== definition.owner) throw new Error('Agent owner is immutable across releases');
    const role = this.roleRegistry.get(definition.role);
    if (!role || role.id !== definition.role) throw new Error(`Unknown canonical Role '${definition.role}'`);
    resolveEffectiveAgentRuntime({
      role,
      agent: definition,
      chatExposure: definition.chat_exposure ?? 'subagent',
      independent: true,
      subjectId: definition.id,
      roleRegistry: this.roleRegistry,
      strictCapabilityCeiling: true,
      validateMcpBindings: this.runtime.validateMcpBindings,
    });
    const next = new Map(this.catalogs);
    const releases = { ...catalog.releases, [definition.version]: AgentReleaseSchema.parse({ ...definition, deprecated: false, deprecation_note: null }) };
    next.set(id, { ...catalog, releases });
    this.commitCatalogs(next);
    const created = this.getAgentVersion(id, definition.version);
    if (!created) throw new Error('New Agent release could not be reloaded');
    return created;
  }

  public activateAgentVersion(
    id: string,
    version: string,
    options: { reason: string; allowDeprecated?: boolean },
  ): AgentRegistryEntry {
    const catalog = this.catalogs.get(id);
    if (!catalog) throw new Error(`Unknown custom Agent '${id}'`);
    const release = catalog.releases[version];
    if (!release) throw new Error(`Unknown Agent release '${id}@${version}'`);
    if (!options.reason || options.reason.trim().length < 3 || options.reason.length > 512) {
      throw new Error('A rollback/activation reason of 3–512 characters is required');
    }
    if (release.deprecated && options.allowDeprecated !== true) throw new Error('Deprecated Agent release requires explicit allowDeprecated');
    const entry = this.getAgentVersion(id, version);
    if (!release.enabled || !entry?.compatible) throw new Error('Agent release is disabled or incompatible with this runtime');
    const next = new Map(this.catalogs);
    const releases = release.deprecated && options.allowDeprecated === true
      ? { ...catalog.releases, [version]: AgentReleaseSchema.parse({ ...release, deprecated: false, deprecation_note: null }) }
      : catalog.releases;
    next.set(id, { ...catalog, releases, active_version: version, rollout: null });
    this.commitCatalogs(next);
    const activated = this.getAgent(id);
    if (!activated) throw new Error('Activated Agent release could not be reloaded');
    return activated;
  }

  public setAgentRolloutPolicy(id: string, rawPolicy: unknown): AgentRolloutPolicy | null {
    const catalog = this.catalogs.get(id);
    if (!catalog) throw new Error(`Unknown custom Agent '${id}'`);
    let policyInput = rawPolicy;
    if (rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy)) {
      const candidate = rawPolicy as Record<string, unknown>;
      if (candidate['strategy'] === 'percentage') {
        if (Object.prototype.hasOwnProperty.call(candidate, 'salt')) {
          throw new Error('Rollout salt is managed by the server and cannot be supplied by callers');
        }
        policyInput = { ...candidate, salt: randomUUID() };
      }
    }
    const policy = policyInput === null ? null : AgentRolloutPolicySchema.parse(policyInput);
    if (policy) {
      if (policy.candidate_version === catalog.active_version) throw new Error('Rollout candidate must differ from active version');
      const release = catalog.releases[policy.candidate_version];
      const candidate = release ? this.getAgentVersion(id, policy.candidate_version) : undefined;
      if (!release || release.deprecated || !release.enabled || !candidate?.compatible) {
        throw new Error('Rollout candidate must be stored, enabled, non-deprecated and runtime-compatible');
      }
    }
    const next = new Map(this.catalogs);
    next.set(id, { ...catalog, rollout: policy });
    this.commitCatalogs(next);
    return policy;
  }

  public deprecateAgentVersion(id: string, version: string, note: string): AgentVersionView {
    const catalog = this.catalogs.get(id);
    if (!catalog) throw new Error(`Unknown custom Agent '${id}'`);
    if (!note || note.trim().length < 3 || note.length > 512) throw new Error('Deprecation note of 3–512 characters is required');
    if (catalog.active_version === version) throw new Error('Activate another Agent release before deprecating the current active version');
    const release = catalog.releases[version];
    if (!release) throw new Error(`Unknown Agent release '${id}@${version}'`);
    const next = new Map(this.catalogs);
    const releases = {
      ...catalog.releases,
      [version]: AgentReleaseSchema.parse({ ...release, deprecated: true, deprecation_note: note.trim() }),
    };
    const rollout = catalog.rollout?.candidate_version === version ? null : catalog.rollout;
    next.set(id, { ...catalog, releases, rollout });
    this.commitCatalogs(next);
    const view = this.listAgentVersions(id).find((item) => item.version === version);
    if (!view) throw new Error('Deprecated Agent release could not be reloaded');
    return view;
  }
}
