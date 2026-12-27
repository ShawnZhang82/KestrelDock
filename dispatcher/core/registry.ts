import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { RoleDefinition, RoleGroupDefinition, RoleSkillContent, RoleSource, SkillCatalogEntry } from './types.js';
import {
  isCanonicalSkillId,
  MAX_ROLE_SKILLS_TOTAL_BYTES,
  parseSkillMarkdown,
  resolveAndLoadRoleSkill,
  scanSharedSkillsCatalog,
} from './skills.js';
import { normalizeWorkerRef, WORKER_REF_RE } from './worker-registry.js';

const PipelineStepSchema = z.object({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
});

export const McpToolBindingSchema = z.object({
  server: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  allow: z.array(z.string().min(1)).min(1),
});

export const GroupManifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional(),
  title: z.string().min(1),
  description: z.string().default(''),
  enabled: z.boolean().default(true),
  default_adapter: z
    .enum(['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage'])
    .optional(),
  default_allowed_workers: z.array(z.string().regex(WORKER_REF_RE)).min(1).max(32).optional(),
  default_worker: z.string().regex(WORKER_REF_RE).optional(),
  default_capability: z.string().min(1).nullable().optional(),
  default_sandbox_profile: z
    .enum(['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net'])
    .optional(),
});

export const RoleEntrySchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional(),
  description: z.string().default(''),
  enabled: z.boolean().default(true),
  adapter: z.enum(['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage']),
  worker_id: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional(),
  allowed_workers: z.array(z.string().regex(WORKER_REF_RE)).min(1).max(32).optional(),
  default_worker: z.string().regex(WORKER_REF_RE).optional(),
  capability: z.string().min(1).nullable().default(null),
  data_policy: z.enum(['local_only', 'cloud_allowed']).default('local_only'),
  pre_pipeline: z.array(PipelineStepSchema).default([]),
  post_pipeline: z.array(PipelineStepSchema).default([]),
  tool_command_profile: z.string().min(1).optional(),
  on_failure_adapter: z
    .enum(['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage'])
    .optional(),
  soul: z.string().min(1).default('SOUL.md'),
  skill_mode: z.literal('explicit_only').default('explicit_only'),
  skills: z.array(z.string().min(1)).default([]),
  tools: z.array(z.string().min(1)).default([]),
  mcp_tools: z.array(McpToolBindingSchema).default([]),
  sandbox_profile: z
    .enum(['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net'])
    .default('readonly_local_only'),
  write_access: z.enum(['none', 'artifacts_only', 'workspace_direct', 'isolated_worktree']).default('none'),
  permission_tier: z.enum(['read', 'write', 'execute', 'deploy', 'admin']).default('read'),
  /** P28.3: Optional declarative zero-model degradation contract. */
  fallback_plan: z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}@[0-9]+\.[0-9]+\.[0-9]+$/),
    fulfillment: z.enum(['complete', 'partial', 'context_only']),
  }).strict().optional(),
  allow_nested_subagents: z.boolean().default(false),
  idempotent: z.boolean().default(true),
  max_retries: z.number().int().min(0).max(5).default(1),
  /** Trusted operator-set priority; callers cannot override this per task. */
  queue_priority: z.number().int().min(-10).max(10).default(0),
  /** Per-node concurrency cap for this role; null preserves the global worker limit only. */
  max_concurrent_tasks: z.number().int().min(1).max(64).nullable().default(null),
  timeout_seconds: z.number().int().min(5).max(3600).default(180),
  max_turns: z.number().int().min(1).max(30).default(4),
  result_schema: z.string().min(1).optional(),
});

const LegacyRegistryFileSchema = z.object({
  version: z.literal(3),
  roles: z.record(z.string().min(1), RoleEntrySchema),
});

const GroupedRegistryFileSchema = z.object({
  version: z.literal(4),
  mode: z.literal('grouped_directories'),
  default_schema: z.string().min(1).default('schemas/generic-report.json'),
});

export const OverrideFlagSchema = z.union([
  z.boolean(),
  z.object({ enabled: z.boolean().optional(), deleted: z.boolean().optional() }).strict(),
]);
export const OverridesFileSchema = z.object({
  groups: z.record(z.string(), OverrideFlagSchema).default({}),
  roles: z.record(z.string(), OverrideFlagSchema).default({}),
});
export type OverrideFlagValue = z.infer<typeof OverrideFlagSchema>;
export function normalizeOverrideEntry(v: OverrideFlagValue | undefined): { enabled?: boolean; deleted?: boolean } {
  if (typeof v === 'boolean') return { enabled: v };
  if (v && typeof v === 'object') return { ...(v.enabled !== undefined ? { enabled: v.enabled } : {}), ...(v.deleted !== undefined ? { deleted: v.deleted } : {}) };
  return {};
}

export interface RoleRegistryLoadOptions {
  userRolesDir?: string;
  userSkillsDir?: string;
  cloudRolePolicy?: {
    allow_cloud_for_builtin_roles: boolean;
    role_policy_overrides: Record<string, 'local_only' | 'cloud_allowed'>;
  };
}

function resolveFileInRoleOrProject(
  roleDir: string,
  projectRoot: string,
  relPath: string,
  fallbackRoleDir?: string,
): string {
  const inRole = path.resolve(roleDir, relPath);
  if (fs.existsSync(inRole)) return inRole;
  if (fallbackRoleDir && fallbackRoleDir !== roleDir) {
    const inFallback = path.resolve(fallbackRoleDir, relPath);
    if (fs.existsSync(inFallback)) return inFallback;
  }
  return path.resolve(projectRoot, relPath);
}

function buildRoleDefinition(params: {
  groupId: string;
  roleName: string;
  roleDir: string;
  fallbackRoleDir?: string;
  builtinSharedSkillsDir: string;
  userSkillsDir?: string;
  projectRoot: string;
  defaultSchemaPath: string;
  entry: z.infer<typeof RoleEntrySchema>;
  source: RoleSource;
  groupEnabled: boolean;
  groupDef?: RoleGroupDefinition;
}): { role: RoleDefinition; schema: Record<string, unknown> } {
  const {
    groupId,
    roleName,
    roleDir,
    fallbackRoleDir,
    builtinSharedSkillsDir,
    userSkillsDir,
    projectRoot,
    defaultSchemaPath,
    entry,
    source,
    groupEnabled,
    groupDef,
  } = params;

  const canonicalId = `${groupId}/${roleName}`;
  const legacyWorkerRef =
    entry.adapter === 'cli_worker' && entry.worker_id
      ? entry.worker_id
      : `builtin:${entry.adapter}`;
  const inheritGroupWorkers =
    !entry.allowed_workers &&
    entry.adapter !== 'tool_worker' &&
    Boolean(groupDef?.default_allowed_workers?.length);
  const rawAllowedWorkers = entry.allowed_workers
    ? entry.allowed_workers.map((w) => normalizeWorkerRef(w))
    : inheritGroupWorkers
      ? groupDef!.default_allowed_workers!.map((w) => normalizeWorkerRef(w))
      : [legacyWorkerRef];
  const allowedWorkers = Array.from(new Set(rawAllowedWorkers));
  const defaultWorker = entry.default_worker
    ? normalizeWorkerRef(entry.default_worker)
    : inheritGroupWorkers && groupDef?.default_worker
      ? normalizeWorkerRef(groupDef.default_worker)
      : entry.allowed_workers
        ? allowedWorkers[0]!
        : legacyWorkerRef;
  if (entry.default_worker && !allowedWorkers.includes(defaultWorker)) {
    throw new Error(
      `Role '${canonicalId}' default_worker '${defaultWorker}' must be included in allowed_workers (${allowedWorkers.join(', ')})`,
    );
  }
  if (!allowedWorkers.includes(defaultWorker)) {
    allowedWorkers.unshift(defaultWorker);
  }
  const soulPath = resolveFileInRoleOrProject(roleDir, projectRoot, entry.soul, fallbackRoleDir);
  if (!fs.existsSync(soulPath)) {
    throw new Error(`Role '${canonicalId}' SOUL file not found: ${soulPath}`);
  }
  const soulContent = fs.readFileSync(soulPath, 'utf8').trim();

  const skillContents: RoleSkillContent[] = [];
  const roleToolSet = new Set(entry.tools);
  let totalSkillBytes = 0;
  for (const relSkill of entry.skills) {
    const loadedSkill = resolveAndLoadRoleSkill({
      roleId: canonicalId,
      ref: relSkill,
      roleDir,
      fallbackRoleDir,
      projectRoot,
      builtinSharedSkillsDir,
      userSkillsDir,
    });
    if (loadedSkill.required_tools && loadedSkill.required_tools.length > 0) {
      const missingTools = loadedSkill.required_tools.filter((t) => !roleToolSet.has(t));
      if (missingTools.length > 0) {
        throw new Error(
          `Role '${canonicalId}' skill '${loadedSkill.id ?? relSkill}' requires missing tool(s): ${missingTools.join(', ')}`,
        );
      }
    }
    totalSkillBytes += Buffer.byteLength(loadedSkill.content, 'utf8');
    if (totalSkillBytes > MAX_ROLE_SKILLS_TOTAL_BYTES) {
      throw new Error(
        `Role '${canonicalId}' combined skills exceed max budget (${totalSkillBytes} > ${MAX_ROLE_SKILLS_TOTAL_BYTES} bytes)`,
      );
    }
    skillContents.push(loadedSkill);
  }

  let schemaPath: string;
  let schemaRelLabel: string;
  if (entry.result_schema) {
    schemaPath = resolveFileInRoleOrProject(roleDir, projectRoot, entry.result_schema, fallbackRoleDir);
    schemaRelLabel = entry.result_schema;
  } else {
    const localSchema = path.join(roleDir, 'schema.json');
    if (fs.existsSync(localSchema)) {
      schemaPath = localSchema;
      schemaRelLabel = path.relative(projectRoot, localSchema);
    } else {
      schemaPath = defaultSchemaPath;
      schemaRelLabel = path.relative(projectRoot, defaultSchemaPath);
    }
  }

  if (!fs.existsSync(schemaPath)) {
    throw new Error(`Role '${canonicalId}' result_schema not found: ${schemaPath}`);
  }
  const schemaRaw = fs.readFileSync(schemaPath, 'utf8');
  const schemaJson = JSON.parse(schemaRaw) as Record<string, unknown>;

  const roleHasher = createHash('sha256')
    .update(canonicalId)
    .update(JSON.stringify(entry))
    .update('\n---SOUL---\n')
    .update(soulContent)
    .update('\n---SCHEMA---\n')
    .update(schemaRaw);
  for (const sk of skillContents) {
    roleHasher
      .update('\n---SKILL---\n')
      .update(sk.id ?? sk.path)
      .update(sk.sha256 ?? '')
      .update(sk.content);
  }
  const configHash = roleHasher.digest('hex');

  const role: RoleDefinition = {
    id: canonicalId,
    group: groupId,
    name: roleName,
    description: entry.description,
    source,
    groupEnabled,
    enabled: entry.enabled,
    adapter: entry.adapter,
    worker_id: entry.worker_id,
    allowed_workers: allowedWorkers,
    default_worker: defaultWorker,
    capability: entry.capability,
    data_policy: entry.data_policy,
    pre_pipeline: entry.pre_pipeline,
    post_pipeline: entry.post_pipeline,
    tool_command_profile: entry.tool_command_profile,
    on_failure_adapter: entry.on_failure_adapter,
    soul: entry.soul,
    soulContent,
    skill_mode: entry.skill_mode,
    skills: entry.skills,
    skillContents,
    tools: [...entry.tools],
    mcp_tools: entry.mcp_tools.map((b) => ({ server: b.server, allow: [...b.allow] })),
    sandbox_profile: entry.sandbox_profile,
    write_access: entry.write_access,
    permission_tier: entry.permission_tier,
    ...(entry.fallback_plan ? { fallback_plan: { ...entry.fallback_plan } } : {}),
    allow_nested_subagents: entry.allow_nested_subagents,
    idempotent: entry.idempotent,
    max_retries: entry.max_retries,
    queue_priority: entry.queue_priority,
    max_concurrent_tasks: entry.max_concurrent_tasks,
    timeout_seconds: entry.timeout_seconds,
    max_turns: entry.max_turns,
    result_schema: schemaRelLabel,
    configHash,
  };

  return { role, schema: schemaJson };
}

function scanGroupedRolesDir(params: {
  rootRolesDir: string;
  builtinSharedSkillsDir: string;
  userSkillsDir?: string;
  projectRoot: string;
  defaultSchemaPath: string;
  isUserLayer: boolean;
  groups: Map<string, RoleGroupDefinition>;
  roles: Map<string, RoleDefinition>;
  schemas: Map<string, Record<string, unknown>>;
}): void {
  const {
    rootRolesDir,
    builtinSharedSkillsDir,
    userSkillsDir,
    projectRoot,
    defaultSchemaPath,
    isUserLayer,
    groups,
    roles,
    schemas,
  } = params;
  if (!fs.existsSync(rootRolesDir)) return;

  const groupEntries = fs
    .readdirSync(rootRolesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const gDir of groupEntries) {
    const groupDirPath = path.join(rootRolesDir, gDir.name);
    const groupYamlPath = path.join(groupDirPath, 'group.yaml');
    const existingGroup = groups.get(gDir.name);

    let groupDef: RoleGroupDefinition;
    if (fs.existsSync(groupYamlPath)) {
      const parsed = GroupManifestSchema.parse(
        parseYaml(fs.readFileSync(groupYamlPath, 'utf8')),
      );
      const groupId = parsed.id ?? gDir.name;
      const source: RoleSource = isUserLayer
        ? existingGroup
          ? 'user_override'
          : 'user'
        : 'builtin';
      groupDef = {
        id: groupId,
        title: parsed.title,
        description: parsed.description,
        enabled: parsed.enabled,
        source,
        default_adapter: parsed.default_adapter,
        default_allowed_workers: parsed.default_allowed_workers?.map((w) => normalizeWorkerRef(w)),
        default_worker: parsed.default_worker ? normalizeWorkerRef(parsed.default_worker) : undefined,
        default_capability: parsed.default_capability,
        default_sandbox_profile: parsed.default_sandbox_profile,
      };
      groups.set(groupId, groupDef);
      if (isUserLayer) {
        for (const [roleKey, existingRole] of roles.entries()) {
          if (existingRole.group !== groupId) continue;
          let updatedRole: RoleDefinition = {
            ...existingRole,
            groupEnabled: groupDef.enabled,
          };
          if (
            existingRole.source === 'builtin' &&
            existingRole.adapter !== 'tool_worker' &&
            groupDef.default_allowed_workers &&
            groupDef.default_allowed_workers.length > 0
          ) {
            const roleBuiltinRef = `builtin:${existingRole.adapter}`;
            const hasSpecializedAdapter = Boolean(
              groupDef.default_adapter && existingRole.adapter !== groupDef.default_adapter,
            );
            const nextAllowed = hasSpecializedAdapter
              ? Array.from(
                  new Set([
                    roleBuiltinRef,
                    ...groupDef.default_allowed_workers.filter((w) => !w.startsWith('builtin:')),
                  ]),
                )
              : Array.from(new Set(groupDef.default_allowed_workers));
            const nextDefault = hasSpecializedAdapter
              ? groupDef.default_worker &&
                !groupDef.default_worker.startsWith('builtin:') &&
                nextAllowed.includes(groupDef.default_worker)
                ? groupDef.default_worker
                : roleBuiltinRef
              : groupDef.default_worker && nextAllowed.includes(groupDef.default_worker)
                ? groupDef.default_worker
                : nextAllowed[0]!;
            updatedRole = {
              ...updatedRole,
              allowed_workers: nextAllowed,
              default_worker: nextDefault,
            };
          }
          roles.set(roleKey, updatedRole);
        }
      }
    } else if (existingGroup) {
      groupDef = existingGroup;
    } else if (isUserLayer) {
      groupDef = {
        id: gDir.name,
        title: gDir.name,
        description: 'Custom user role group',
        enabled: true,
        source: 'user',
      };
      groups.set(gDir.name, groupDef);
    } else {
      continue;
    }

    const roleEntries = fs
      .readdirSync(groupDirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const rDir of roleEntries) {
      const roleDirPath = path.join(groupDirPath, rDir.name);
      const roleYamlPath = path.join(roleDirPath, 'role.yaml');
      if (!fs.existsSync(roleYamlPath)) continue;

      const parsedRole = RoleEntrySchema.parse(
        parseYaml(fs.readFileSync(roleYamlPath, 'utf8')),
      );
      const roleName = parsedRole.name ?? rDir.name;
      const canonicalId = `${groupDef.id}/${roleName}`;
      const existingRole = roles.get(canonicalId);
      const source: RoleSource = isUserLayer
        ? existingRole
          ? 'user_override'
          : 'user'
        : 'builtin';

      const fallbackRoleDir =
        source === 'user_override'
          ? path.join(projectRoot, 'roles', groupDef.id, roleName)
          : undefined;
      const { role, schema } = buildRoleDefinition({
        groupId: groupDef.id,
        roleName,
        roleDir: roleDirPath,
        fallbackRoleDir,
        builtinSharedSkillsDir,
        userSkillsDir,
        projectRoot,
        defaultSchemaPath,
        entry: parsedRole,
        source,
        groupEnabled: groupDef.enabled,
        groupDef,
      });

      roles.set(canonicalId, role);
      schemas.set(canonicalId, schema);
    }
  }
}

export class RoleRegistry {
  private readonly groups = new Map<string, RoleGroupDefinition>();
  private readonly roles = new Map<string, RoleDefinition>();
  private readonly schemas = new Map<string, Record<string, unknown>>();
  private readonly skillsCatalog: SkillCatalogEntry[];
  public readonly registryHash: string;

  constructor(
    roles: Map<string, RoleDefinition>,
    schemas: Map<string, Record<string, unknown>>,
    registryHash: string,
    groups?: Map<string, RoleGroupDefinition>,
    skillsCatalog?: SkillCatalogEntry[],
  ) {
    this.roles = new Map();
    this.schemas = new Map();
    this.skillsCatalog = skillsCatalog ? [...skillsCatalog] : [];

    // Normalize both canonical ("group/name") and legacy bare-name maps passed in tests
    for (const [key, role] of roles.entries()) {
      const group = role.group || 'default';
      const canonicalId = role.id || `${group}/${role.name}`;
      const normalized: RoleDefinition = {
        ...role,
        id: canonicalId,
        group,
        groupEnabled: role.groupEnabled ?? true,
        description: role.description ?? '',
        source: role.source ?? 'builtin',
        mcp_tools: role.mcp_tools ?? [],
        permission_tier: role.permission_tier ?? 'read',
      };
      this.roles.set(canonicalId, normalized);
      const schema = schemas.get(key) ?? schemas.get(canonicalId) ?? schemas.get(role.name);
      if (schema) {
        this.schemas.set(canonicalId, schema);
      }
      if (!groups && !this.groups.has(group)) {
        this.groups.set(group, {
          id: group,
          title: group,
          description: '',
          enabled: true,
          source: 'builtin',
        });
      }
    }

    if (groups) {
      for (const [k, g] of groups.entries()) {
        this.groups.set(k, g);
      }
    }
    this.registryHash = registryHash;
  }

  public static load(
    projectRoot: string,
    registryPath: string,
    options: RoleRegistryLoadOptions = {},
  ): RoleRegistry {
    if (!fs.existsSync(registryPath)) {
      throw new Error(`Role registry not found at ${registryPath}`);
    }
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsedRaw = parseYaml(raw) as { version?: number };

    const groups = new Map<string, RoleGroupDefinition>();
    const roles = new Map<string, RoleDefinition>();
    const schemas = new Map<string, Record<string, unknown>>();
    const builtinRolesDir = path.dirname(registryPath);
    const builtinSharedSkillsDir = path.join(builtinRolesDir, '_skills');
    const userSkillsDir = options.userSkillsDir
      ? path.resolve(options.userSkillsDir)
      : process.env['KESTRELDOCK_USER_SKILLS_DIR']
        ? path.resolve(process.env['KESTRELDOCK_USER_SKILLS_DIR'])
        : path.join(os.homedir(), '.kestreldock', 'skills');

    if (parsedRaw?.version === 3) {
      // Legacy v3 flat registry support
      const parsed = LegacyRegistryFileSchema.parse(parsedRaw);
      const defaultSchemaPath = path.resolve(projectRoot, 'schemas/generic-report.json');
      groups.set('default', {
        id: 'default',
        title: 'Default',
        description: 'Legacy v3 flat role registry',
        enabled: true,
        source: 'builtin',
      });

      for (const [roleName, entry] of Object.entries(parsed.roles)) {
        const { role, schema } = buildRoleDefinition({
          groupId: 'default',
          roleName,
          roleDir: projectRoot,
          builtinSharedSkillsDir,
          userSkillsDir,
          projectRoot,
          defaultSchemaPath,
          entry,
          source: 'builtin',
          groupEnabled: true,
        });
        roles.set(role.id, role);
        schemas.set(role.id, schema);
      }
    } else {
      // Modern v4 grouped directories + user ~/.kestreldock/roles overlay
      const manifest = GroupedRegistryFileSchema.parse(parsedRaw);
      const defaultSchemaPath = path.resolve(projectRoot, manifest.default_schema);
      const userRolesDir = path.resolve(
        options.userRolesDir ??
          process.env['KESTRELDOCK_USER_ROLES_DIR'] ??
          path.join(os.homedir(), '.kestreldock', 'roles'),
      );

      // Layer 1: Built-in groups & roles
      scanGroupedRolesDir({
        rootRolesDir: builtinRolesDir,
        builtinSharedSkillsDir,
        userSkillsDir,
        projectRoot,
        defaultSchemaPath,
        isUserLayer: false,
        groups,
        roles,
        schemas,
      });

      // Layer 2: User custom groups & role overrides (~/.kestreldock/roles)
      if (userRolesDir !== builtinRolesDir) {
        scanGroupedRolesDir({
          rootRolesDir: userRolesDir,
          builtinSharedSkillsDir,
          userSkillsDir,
          projectRoot,
          defaultSchemaPath,
          isUserLayer: true,
          groups,
          roles,
          schemas,
        });
      }

      // Layer 3: User enable/disable overrides (~/.kestreldock/roles/overrides.yaml)
      const overridesPath = path.join(userRolesDir, 'overrides.yaml');
      if (fs.existsSync(overridesPath)) {
        const ovRaw = parseYaml(fs.readFileSync(overridesPath, 'utf8'));
        const ov = OverridesFileSchema.parse(ovRaw ?? {});
        const deletedGroups = new Set<string>();
        for (const [gid, rawFlag] of Object.entries(ov.groups)) {
          const flag = normalizeOverrideEntry(rawFlag);
          if (flag.deleted === true) {
            deletedGroups.add(gid);
            groups.delete(gid);
          } else if (typeof flag.enabled === 'boolean') {
            const g = groups.get(gid);
            if (g) groups.set(gid, { ...g, enabled: flag.enabled });
          }
        }
        for (const [rid, rawFlag] of Object.entries(ov.roles)) {
          const flag = normalizeOverrideEntry(rawFlag);
          if (flag.deleted === true) {
            roles.delete(rid);
            continue;
          }
          const r = roles.get(rid);
          if (r && typeof flag.enabled === 'boolean') roles.set(rid, { ...r, enabled: flag.enabled });
        }
        for (const [rid, r] of Array.from(roles.entries())) {
          if (deletedGroups.has(r.group)) roles.delete(rid);
        }
      }

      // Propagate final group.enabled to every role
      for (const [cid, r] of roles.entries()) {
        const g = groups.get(r.group);
        roles.set(cid, { ...r, groupEnabled: g ? g.enabled : true });
      }
    }

    if (options.cloudRolePolicy) {
      const { allow_cloud_for_builtin_roles, role_policy_overrides } = options.cloudRolePolicy;
      for (const [cid, r] of roles.entries()) {
        const explicitOverride = role_policy_overrides[cid] ?? role_policy_overrides[r.name];
        if (explicitOverride) {
          roles.set(cid, { ...r, data_policy: explicitOverride });
        } else if (
          allow_cloud_for_builtin_roles &&
          r.source === 'builtin' &&
          r.adapter !== 'tool_worker' &&
          r.capability !== 'vision_inspect'
        ) {
          roles.set(cid, { ...r, data_policy: 'cloud_allowed' });
        }
      }
    }

    const overallHasher = createHash('sha256').update(raw);
    for (const [cid, r] of Array.from(roles.entries()).sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      overallHasher
        .update(cid)
        .update(r.configHash)
        .update(String(r.enabled))
        .update(String(r.groupEnabled))
        .update(r.data_policy);
    }

    const skillsCatalog = scanSharedSkillsCatalog({
      builtinSharedSkillsDir,
      userSkillsDir,
    });

    return new RoleRegistry(roles, schemas, overallHasher.digest('hex'), groups, skillsCatalog);
  }

  public listSkills(): SkillCatalogEntry[] {
    return this.skillsCatalog.map((entry) => ({
      ...entry,
      required_tools: [...entry.required_tools],
      optional_mcp_servers: [...entry.optional_mcp_servers],
      tags: [...entry.tags],
    }));
  }

  /**
   * P39.1 — Resolves and validates Agent-scoped canonical shared skills against a bound Role.
   * Enforces canonical IDs (no arbitrary paths), required_tools ⊆ role.tools, and combined 32 KiB budget.
   */
  public resolveSkillsForRole(
    role: RoleDefinition,
    extraSkillIds: readonly string[],
  ): RoleSkillContent[] {
    const merged: RoleSkillContent[] = [...role.skillContents];
    if (!extraSkillIds || extraSkillIds.length === 0) return merged;

    const seenIds = new Set<string>(
      merged.map((s) => s.id).filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const roleToolSet = new Set(role.tools);
    let totalBytes = merged.reduce((sum, s) => sum + Buffer.byteLength(s.content, 'utf8'), 0);
    const catalogById = new Map(this.skillsCatalog.map((e) => [e.id, e]));

    for (const rawId of extraSkillIds) {
      const skillId = String(rawId ?? '').trim();
      if (!isCanonicalSkillId(skillId)) {
        throw new Error(
          `Agent skill '${skillId}' must be a canonical shared skill ID (e.g. "office/word-docs")`,
        );
      }
      const entry = catalogById.get(skillId);
      if (!entry) {
        throw new Error(`Agent references unknown shared skill '${skillId}'`);
      }
      if (entry.required_tools.length > 0) {
        const missing = entry.required_tools.filter((t) => !roleToolSet.has(t));
        if (missing.length > 0) {
          throw new Error(
            `Skill '${skillId}' requires tool(s) not granted to role '${role.id}': ${missing.join(', ')}`,
          );
        }
      }
      if (seenIds.has(skillId)) continue;
      const parsed = parseSkillMarkdown(fs.readFileSync(entry.path, 'utf8'), {
        requireFrontmatter: entry.source === 'builtin_shared',
        expectedId: entry.id,
        sourceLabel: entry.id,
      });
      const contentBytes = Buffer.byteLength(parsed.body, 'utf8');
      totalBytes += contentBytes;
      if (totalBytes > MAX_ROLE_SKILLS_TOTAL_BYTES) {
        throw new Error(
          `Combined skills for role '${role.id}' exceed max budget (${totalBytes} > ${MAX_ROLE_SKILLS_TOTAL_BYTES} bytes)`,
        );
      }
      seenIds.add(skillId);
      merged.push({
        path: entry.path,
        content: parsed.body,
        id: entry.id,
        name: entry.name,
        version: entry.version,
        source: entry.source,
        sha256: entry.sha256,
        estimated_tokens: entry.estimated_tokens,
        required_tools: [...entry.required_tools],
      });
    }

    return merged;
  }

  public resolveSkillsIndependent(
    baseTools: readonly string[],
    skillIds: readonly string[],
  ): { skills: RoleSkillContent[]; grantedTools: string[] } {
    const resolved: RoleSkillContent[] = [];
    const seenIds = new Set<string>();
    const requiredToolSet = new Set<string>(baseTools);
    let totalBytes = 0;
    const catalogById = new Map(this.skillsCatalog.map((e) => [e.id, e]));

    for (const rawId of skillIds) {
      const skillId = String(rawId ?? '').trim();
      if (!isCanonicalSkillId(skillId)) {
        throw new Error(`Agent skill '${skillId}' must be a canonical shared skill ID (e.g. "office/word-docs")`);
      }
      const entry = catalogById.get(skillId);
      if (!entry) {
        throw new Error(`Agent references unknown shared skill '${skillId}'`);
      }
      for (const t of entry.required_tools) requiredToolSet.add(t);
      if (seenIds.has(skillId)) continue;
      const parsed = parseSkillMarkdown(fs.readFileSync(entry.path, 'utf8'), {
        requireFrontmatter: entry.source === 'builtin_shared',
        expectedId: entry.id,
        sourceLabel: entry.id,
      });
      totalBytes += Buffer.byteLength(parsed.body, 'utf8');
      if (totalBytes > MAX_ROLE_SKILLS_TOTAL_BYTES) {
        throw new Error(`Combined Agent skills exceed max budget (${totalBytes} > ${MAX_ROLE_SKILLS_TOTAL_BYTES} bytes)`);
      }
      seenIds.add(skillId);
      resolved.push({
        path: entry.path,
        content: parsed.body,
        id: entry.id,
        name: entry.name,
        version: entry.version,
        source: entry.source,
        sha256: entry.sha256,
        estimated_tokens: entry.estimated_tokens,
        required_tools: [...entry.required_tools],
      });
    }
    return { skills: resolved, grantedTools: Array.from(requiredToolSet) };
  }

  /**
   * Resolves a role by canonical ID ("coding/scout") or unambiguous short name ("scout").
   */
  public resolve(idOrShortName: string): RoleDefinition | undefined {
    const direct = this.roles.get(idOrShortName);
    if (direct) return direct;

    const matches = Array.from(this.roles.values()).filter(
      (r) => r.name === idOrShortName,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous role name '${idOrShortName}'. Please specify full group/role ID: ${matches.map((m) => m.id).join(', ')}`,
      );
    }
    return undefined;
  }

  public get(name: string): RoleDefinition | undefined {
    return this.resolve(name);
  }

  public requireEnabled(name: string): RoleDefinition {
    const role = this.resolve(name);
    if (!role) {
      throw new Error(
        `Unknown role '${name}'. Registered roles: ${this.listIds().join(', ')}`,
      );
    }
    if (!role.groupEnabled) {
      throw new Error(
        `Role '${role.id}' belongs to group '${role.group}', which is currently disabled`,
      );
    }
    if (!role.enabled) {
      throw new Error(
        `Role '${role.id}' is registered but currently disabled`,
      );
    }
    return role;
  }

  public getSchema(idOrShortName: string): Record<string, unknown> {
    const role = this.resolve(idOrShortName);
    const key = role ? role.id : idOrShortName;
    const schema = this.schemas.get(key);
    if (!schema) {
      throw new Error(`Missing JSON schema for role '${idOrShortName}'`);
    }
    return schema;
  }

  public getGroup(groupId: string): RoleGroupDefinition | undefined {
    return this.groups.get(groupId);
  }

  public listGroups(): RoleGroupDefinition[] {
    return Array.from(this.groups.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public listAll(filter?: { group?: string; enabledOnly?: boolean }): RoleDefinition[] {
    return Array.from(this.roles.values())
      .filter((r) => {
        if (filter?.group && r.group !== filter.group) return false;
        if (filter?.enabledOnly && (!r.enabled || !r.groupEnabled)) return false;
        return true;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  public listIds(): string[] {
    return this.listAll().map((r) => r.id);
  }

  public listNames(): string[] {
    return this.listAll().map((r) => r.name);
  }
}
