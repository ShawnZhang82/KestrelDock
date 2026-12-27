import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { RoleRegistry } from './registry.js';
import type { RoleMcpToolBinding } from './types.js';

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
    value: unknown;
    summary?: string | null;
  }> = [],
): string {
  const hasProfile =
    Boolean(agent.persona_overlay) ||
    Boolean(agent.reasoning_style) ||
    Boolean(agent.focus_bias && agent.focus_bias.length > 0) ||
    memoryEntries.length > 0;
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
  if (memoryEntries.length > 0) {
    lines.push(`### Persistent Memory (${agent.memory_namespace ?? agent.id})`);
    for (const entry of memoryEntries.slice(0, 12)) {
      const rendered =
        entry.summary ??
        (typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value));
      lines.push(`- [${entry.kind}] **${entry.entryKey}**: ${rendered.slice(0, 260)}`);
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
}
export interface AgentRegistryEntry extends AgentDefinition {
  source: 'builtin_role' | 'role_alias' | 'local_registry';
  role_enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  effective_enabled: boolean;
  active_version?: string;
  deprecated?: boolean;
  rollout_candidate?: boolean;
  rollout_strategy?: 'percentage' | 'allowlist' | null;
  rollout_percentage?: number | null;
}

export interface AgentRegistryRuntime {
  platform?: NodeJS.Platform;
  architecture?: string;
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
  private readonly runtime: Required<AgentRegistryRuntime>;
  private entries = new Map<string, AgentRegistryEntry>();
  private catalogs = new Map<string, AgentCatalogRecord>();

  constructor(roleRegistry: RoleRegistry, configPath: string, runtime: AgentRegistryRuntime = {}) {
    this.roleRegistry = roleRegistry;
    this.configPath = path.resolve(configPath);
    this.runtime = {
      platform: runtime.platform ?? process.platform,
      architecture: runtime.architecture ?? process.arch,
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
        if (release.mcp_tools !== undefined) {
          narrowRoleMcpTools(role.mcp_tools, release.mcp_tools, `${id}@${version}`);
        }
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
    metadata: { activeVersion?: string; rollout?: AgentRolloutPolicy | null } = {},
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
    return {
      ...definition,
      chat_exposure: definition.chat_exposure ?? (source === 'local_registry' ? 'assistant' : 'subagent'),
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
    };
  }

  public reload(roleRegistry: RoleRegistry = this.roleRegistry): void {
    this.roleRegistry = roleRegistry;
    const next = new Map<string, AgentRegistryEntry>();
    const catalogs = new Map<string, AgentCatalogRecord>();
    try {
      for (const role of roleRegistry.listAll()) {
        const isUserRole = role.source === 'user';
        const id = `${isUserRole ? 'role' : 'builtin'}:${role.id}`;
        const definition = AgentDefinitionSchema.parse({
          id,
          version: '1.0.0',
          owner: role.source === 'builtin' ? 'kestreldock' : 'local',
          role: role.id,
          enabled: true,
          description: role.description,
          compatibility: {},
        });
        next.set(id, this.buildEntry(definition, isUserRole ? 'role_alias' : 'builtin_role', { activeVersion: '1.0.0' }));
      }
      const generalRole = this.roleRegistry.get('general/researcher');
      const generalAssistant = generalRole ? AgentDefinitionSchema.parse({
        id: 'general-assistant',
        version: '1.0.0',
        owner: 'kestreldock',
        role: 'general/researcher',
        enabled: true,
        description: '通用助手（日常对话）',
        chat_exposure: 'assistant',
        compatibility: {},
      }) : null;
      if (generalAssistant) {
        next.set(generalAssistant.id, this.buildEntry(generalAssistant, 'builtin_role', { activeVersion: '1.0.0' }));
      }
      for (const [id, catalog] of this.readLocalCatalogs()) {
        if (next.has(id)) throw new Error(`Agent ID '${id}' conflicts with a built-in Agent`);
        const active = catalog.releases[catalog.active_version];
        if (!active) throw new Error(`Agent '${id}' active release is missing`);
        next.set(id, this.buildEntry(active, 'local_registry', {
          activeVersion: catalog.active_version,
          rollout: catalog.rollout,
        }));
        catalogs.set(id, catalog);
      }
      this.entries = next;
      this.catalogs = catalogs;
    } catch (error) {
      this.entries = new Map();
      this.catalogs = new Map();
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

  public getAgent(id: string): AgentRegistryEntry | undefined {
    const entry = this.entries.get(id);
    return entry ? this.cloneEntry(entry) : undefined;
  }

  public getAgentVersion(id: string, version: string): AgentRegistryEntry | undefined {
    const builtin = this.entries.get(id);
    if (builtin && (builtin.source === 'builtin_role' || builtin.source === 'role_alias')) {
      return version === '1.0.0' ? this.cloneEntry(builtin) : undefined;
    }
    const catalog = this.catalogs.get(id);
    const release = catalog?.releases[version];
    if (!release || !catalog) return undefined;
    return this.cloneEntry(this.buildEntry(release, 'local_registry', {
      activeVersion: catalog.active_version,
      rollout: catalog.rollout,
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
      };
    });
  }

  private commitCatalogs(next: Map<string, AgentCatalogRecord>): void {
    this.writeCatalogs(next);
    this.reload();
  }

  public registerAgent(input: unknown): AgentRegistryEntry {
    const definition = AgentDefinitionSchema.parse(input);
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
    if (definition.mcp_tools !== undefined) {
      narrowRoleMcpTools(role.mcp_tools, definition.mcp_tools, definition.id);
    }
    if (definition.skills && definition.skills.length > 0) {
      this.roleRegistry.resolveSkillsForRole(role, definition.skills);
    }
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
  public upsertAgent(input: {
    id: string;
    role: string;
    version?: string;
    owner?: string;
    enabled?: boolean;
    description?: string;
    compatibility?: { platforms?: ("linux" | "darwin" | "win32")[]; architectures?: string[] };
    preferred_worker?: string;
    network_scope?: "local_only" | "any" | null;
    mcp_tools?: RoleMcpToolBinding[] | null;
    skills?: string[];
    persona_overlay?: string;
    reasoning_style?: AgentReasoningStyle | null;
    model_tier?: AgentModelTier | null;
    focus_bias?: string[];
    memory_namespace?: string;
    allowed_workflows?: string[] | null;
    chat_exposure?: 'assistant' | 'subagent' | null;
  }): AgentRegistryEntry {
    if (input.id.startsWith("builtin:") || input.id.startsWith("role:")) {
      throw new Error(`Agent ID '${input.id}' uses a reserved namespace`);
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
      input.skills !== undefined
        ? Array.from(new Set(input.skills.map((s) => s.trim()).filter(Boolean)))
        : activeExisting?.skills;
    const personaOverlay =
      input.persona_overlay !== undefined ? input.persona_overlay : activeExisting?.persona_overlay;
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
    const memoryNamespace =
      input.memory_namespace !== undefined ? input.memory_namespace : activeExisting?.memory_namespace;
    const allowedWorkflows =
      input.allowed_workflows === null
        ? undefined
        : input.allowed_workflows !== undefined
          ? Array.from(new Set(input.allowed_workflows.map((w) => w.trim()).filter(Boolean)))
          : activeExisting?.allowed_workflows;
    const chatExposure =
      input.chat_exposure !== undefined ? input.chat_exposure ?? undefined : activeExisting?.chat_exposure;
    const definition = AgentDefinitionSchema.parse({
      id: input.id,
      version,
      owner,
      role: input.role,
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
    });
    const role = this.roleRegistry.get(definition.role);
    if (!role || role.id !== definition.role) {
      throw new Error(`Agent '${definition.id}' references unknown canonical role '${definition.role}'`);
    }
    if (definition.mcp_tools !== undefined) {
      narrowRoleMcpTools(role.mcp_tools, definition.mcp_tools, definition.id);
    }
    if (definition.skills && definition.skills.length > 0) {
      this.roleRegistry.resolveSkillsForRole(role, definition.skills);
    }
    const next = new Map(this.catalogs);
    const existingReleases = existing ? { ...existing.releases } : {};
    // Keep owner consistent across existing releases when updated in-place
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
    const updated = this.getAgent(definition.id);
    if (!updated) throw new Error(`Agent '${definition.id}' was not visible after registry reload`);
    return updated;
  }

  public deleteAgent(id: string): { deleted: boolean; id: string } {
    const trimmed = id.trim();
    if (!trimmed) {
      throw new Error('Agent ID is required');
    }
    if (trimmed.startsWith('builtin:') || trimmed.startsWith('role:')) {
      throw new Error(`Cannot delete built-in or reserved Agent '${trimmed}'`);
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
