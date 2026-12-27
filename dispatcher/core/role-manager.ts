import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { LoadedConfig } from './config.js';
import { GroupManifestSchema, OverridesFileSchema, RoleEntrySchema, RoleRegistry, normalizeOverrideEntry, type OverrideFlagValue } from './registry.js';
import { randomUUID } from 'node:crypto';
import {
  MAX_ROLE_SKILLS_TOTAL_BYTES,
  resolveAndLoadRoleSkill,
} from './skills.js';
import type {
  DataPolicy,
  RoleDefinition,
  RoleGroupDefinition,
  RoleMcpToolBinding,
  SandboxProfile,
  WorkerAdapterName,
  WriteAccess,
  PermissionTier,
  SkillCatalogEntry,
} from './types.js';
import type { McpClientPool } from './mcp-client-pool.js';
import { getRoleAllowedWorkers, getRoleDefaultWorkerRef, normalizeWorkerRef, parseWorkerRef, type WorkerRegistry } from './worker-registry.js';

const SLUG_RE = /^[a-z][a-z0-9_-]{0,47}$/;

function assertValidSlug(label: string, value: string): void {
  if (!SLUG_RE.test(value)) {
    throw new Error(
      `Invalid ${label} '${value}': must start with a lowercase letter and contain only [a-z0-9_-] (max 48 chars)`,
    );
  }
}

export interface CreateGroupInput {
  id: string;
  title: string;
  description?: string;
  enabled?: boolean;
  default_adapter?: WorkerAdapterName;
  default_capability?: string | null;
  default_sandbox_profile?: SandboxProfile;
}

export interface SaveRoleInput {
  group: string;
  name: string;
  description?: string;
  enabled?: boolean;
  adapter: WorkerAdapterName;
  worker_id?: string;
  allowed_workers?: string[];
  default_worker?: string;
  capability: string | null;
  data_policy?: DataPolicy;
  pre_pipeline?: Array<{ tool: string; args?: Record<string, unknown> }>;
  post_pipeline?: Array<{ tool: string; args?: Record<string, unknown> }>;
  tool_command_profile?: string;
  on_failure_adapter?: WorkerAdapterName;
  tools?: string[];
  mcp_tools?: RoleMcpToolBinding[];
  skills?: string[];
  sandbox_profile?: SandboxProfile;
  write_access?: WriteAccess;
  permission_tier?: PermissionTier;
  idempotent?: boolean;
  max_retries?: number;
  queue_priority?: number;
  max_concurrent_tasks?: number | null;
  timeout_seconds?: number;
  max_turns?: number;
  result_schema?: string;
  soulContent: string;
  allow_nested_subagents?: boolean;
}

interface OverridesData {
  groups: Record<string, OverrideFlagValue>;
  roles: Record<string, OverrideFlagValue>;
}

/**
 * Local-only role & group manager writing exclusively under `~/.kestreldock/roles/`
 * (or `config.paths.userRolesDir`) so KestrelDock's built-in source files stay clean.
 */
export class RoleManager {
  private readonly config: LoadedConfig;

  constructor(config: LoadedConfig) {
    this.config = config;
  }

  public get userRolesDir(): string {
    return this.config.paths.userRolesDir;
  }

  public get userSkillsDir(): string {
    return this.config.paths.userSkillsDir;
  }

  public get builtinRolesDir(): string {
    return path.dirname(this.config.paths.rolesRegistry);
  }

  public get builtinSharedSkillsDir(): string {
    return path.join(this.builtinRolesDir, '_skills');
  }

  private get overridesPath(): string {
    return path.join(this.userRolesDir, 'overrides.yaml');
  }

  public loadRegistry(): RoleRegistry {
    return RoleRegistry.load(this.config.projectRoot, this.config.paths.rolesRegistry, {
      userRolesDir: this.userRolesDir,
      userSkillsDir: this.userSkillsDir,
      cloudRolePolicy: this.config.cloudRolePolicy,
    });
  }

  public listSkills(): SkillCatalogEntry[] {
    return this.loadRegistry().listSkills();
  }

  private async readOverrides(): Promise<OverridesData> {
    if (!fs.existsSync(this.overridesPath)) {
      return { groups: {}, roles: {} };
    }
    try {
      const raw = parseYaml(await fsp.readFile(this.overridesPath, 'utf8'));
      const parsed = OverridesFileSchema.safeParse(raw ?? {});
      if (!parsed.success) return { groups: {}, roles: {} };
      return { groups: { ...parsed.data.groups }, roles: { ...parsed.data.roles } };
    } catch {
      return { groups: {}, roles: {} };
    }
  }

  private async writeOverrides(data: OverridesData): Promise<void> {
    await fsp.mkdir(this.userRolesDir, { recursive: true });
    const parsed = OverridesFileSchema.parse(data);
    const tmp = `${this.overridesPath}.tmp-${randomUUID()}`;
    try {
      await fsp.writeFile(tmp, stringifyYaml(parsed), 'utf8');
      await fsp.rename(tmp, this.overridesPath);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  public async getTombstonedOverrides(): Promise<{ groups: string[]; roles: string[] }> {
    const ov = await this.readOverrides();
    return {
      groups: Object.keys(ov.groups).filter((k) => normalizeOverrideEntry(ov.groups[k]).deleted === true).sort(),
      roles: Object.keys(ov.roles).filter((k) => normalizeOverrideEntry(ov.roles[k]).deleted === true).sort(),
    };
  }

  public async createGroup(input: CreateGroupInput): Promise<RoleGroupDefinition> {
    assertValidSlug('group id', input.id);
    if (!input.title || !input.title.trim()) {
      throw new Error('Group title must be non-empty');
    }

    const payload = GroupManifestSchema.parse({
      id: input.id,
      title: input.title.trim(),
      description: (input.description ?? '').trim(),
      enabled: input.enabled ?? true,
      default_adapter: input.default_adapter ?? 'generic_agent',
      default_capability:
        input.default_capability !== undefined ? input.default_capability : 'general_research',
      default_sandbox_profile: input.default_sandbox_profile ?? 'readonly_local_only',
    });

    const groupDir = path.join(this.userRolesDir, input.id);
    await fsp.mkdir(groupDir, { recursive: true });
    await fsp.writeFile(path.join(groupDir, 'group.yaml'), stringifyYaml(payload), 'utf8');
    const ovCreate = await this.readOverrides();
    if (input.id in ovCreate.groups) {
      ovCreate.groups[input.id] = { enabled: input.enabled ?? true, deleted: false };
      await this.writeOverrides(ovCreate);
    }
    const reg = this.loadRegistry();
    const created = reg.getGroup(input.id);
    if (!created) throw new Error(`Failed to reload group '${input.id}'`);
    return created;
  }

  public async setGroupEnabled(groupId: string, enabled: boolean): Promise<RoleGroupDefinition> {
    assertValidSlug('group id', groupId);
    const reg = this.loadRegistry();
    if (
      !reg.getGroup(groupId) &&
      !fs.existsSync(path.join(this.builtinRolesDir, groupId)) &&
      !fs.existsSync(path.join(this.userRolesDir, groupId))
    ) {
      throw new Error(`Unknown role group '${groupId}'`);
    }
    const ov = await this.readOverrides();
    ov.groups[groupId] = { enabled, deleted: false };
    await this.writeOverrides(ov);

    const refreshed = this.loadRegistry();
    return refreshed.getGroup(groupId)!;
  }

  public async deleteGroup(groupId: string): Promise<{ removed: boolean; tombstoned?: boolean }> {
    assertValidSlug('group id', groupId);
    const builtinDir = path.join(this.builtinRolesDir, groupId);
    const ov = await this.readOverrides();
    if (fs.existsSync(builtinDir)) {
      ov.groups[groupId] = { enabled: false, deleted: true };
      await this.writeOverrides(ov);
      return { removed: true, tombstoned: true };
    }
    const userDir = path.join(this.userRolesDir, groupId);
    if (!fs.existsSync(userDir)) {
      return { removed: false };
    }
    const rolesInside = this.loadRegistry().listAll({ group: groupId });
    if (rolesInside.length > 0) {
      const err = new Error(`Group '${groupId}' still contains roles: ${rolesInside.map((r) => r.id).join(', ')}`) as Error & { code?: string };
      err.code = 'group_not_empty';
      throw err;
    }
    await fsp.rm(userDir, { recursive: true, force: true });
    delete ov.groups[groupId];
    for (const key of Object.keys(ov.roles)) {
      if (key.startsWith(`${groupId}/`)) delete ov.roles[key];
    }
    await this.writeOverrides(ov);
    return { removed: true, tombstoned: false };
  }

  public async saveRole(input: SaveRoleInput): Promise<RoleDefinition> {
    assertValidSlug('group id', input.group);
    assertValidSlug('role name', input.name);

    const soulText = input.soulContent.trim();
    if (!soulText) {
      throw new Error('SOUL.md content cannot be empty');
    }

    const existingReg = this.loadRegistry();
    const existingGroup = existingReg.getGroup(input.group);
    if (!existingGroup) {
      await this.createGroup({
        id: input.group,
        title: input.group,
        description: `User custom role group '${input.group}'`,
      });
    }

    // Preserve built-in skills / pipelines if overriding an existing built-in role without specifying them
    const existingRole = existingReg.get(`${input.group}/${input.name}`);

    const roleYamlObj: Record<string, unknown> = {
      name: input.name,
      description: (input.description ?? existingRole?.description ?? '').trim(),
      enabled: input.enabled ?? existingRole?.enabled ?? true,
      adapter: input.adapter,
      ...(input.adapter === 'cli_worker' && (input.worker_id ?? existingRole?.worker_id)
        ? { worker_id: input.worker_id ?? existingRole?.worker_id }
        : {}),
      ...((input.allowed_workers ?? existingRole?.allowed_workers)?.length
        ? {
            allowed_workers: Array.from(
              new Set(
                (input.allowed_workers ?? existingRole?.allowed_workers ?? []).map((w) =>
                  normalizeWorkerRef(w),
                ),
              ),
            ),
          }
        : {}),
      ...(input.default_worker ?? existingRole?.default_worker
        ? { default_worker: normalizeWorkerRef((input.default_worker ?? existingRole?.default_worker)!) }
        : {}),
      capability: input.capability,
      data_policy: input.data_policy ?? existingRole?.data_policy ?? 'local_only',
      pre_pipeline: input.pre_pipeline ?? existingRole?.pre_pipeline ?? [],
      post_pipeline: input.post_pipeline ?? existingRole?.post_pipeline ?? [],
      soul: 'SOUL.md',
      skill_mode: 'explicit_only',
      skills:
        input.skills !== undefined
          ? Array.from(new Set(input.skills.map((s) => s.trim()).filter(Boolean)))
          : existingRole?.skills
            ? [...existingRole.skills]
            : [],
      tools: input.tools ?? existingRole?.tools ?? ['read'],
      mcp_tools:
        input.mcp_tools !== undefined ? input.mcp_tools : (existingRole?.mcp_tools ?? []),
      sandbox_profile:
        input.sandbox_profile ?? existingRole?.sandbox_profile ?? 'readonly_local_only',
      write_access: input.write_access ?? existingRole?.write_access ?? 'artifacts_only',
      permission_tier: input.permission_tier ?? existingRole?.permission_tier ?? 'read',
      allow_nested_subagents: input.allow_nested_subagents ?? existingRole?.allow_nested_subagents ?? false,
      idempotent: input.idempotent ?? existingRole?.idempotent ?? true,
      max_retries: input.max_retries ?? existingRole?.max_retries ?? 1,
      queue_priority: input.queue_priority ?? existingRole?.queue_priority ?? 0,
      max_concurrent_tasks: input.max_concurrent_tasks !== undefined
        ? input.max_concurrent_tasks
        : existingRole?.max_concurrent_tasks ?? null,
      timeout_seconds: input.timeout_seconds ?? existingRole?.timeout_seconds ?? 240,
      max_turns: input.max_turns ?? existingRole?.max_turns ?? 4,
    };

    if (input.tool_command_profile ?? existingRole?.tool_command_profile) {
      roleYamlObj['tool_command_profile'] =
        input.tool_command_profile ?? existingRole?.tool_command_profile;
    }
    if (input.on_failure_adapter ?? existingRole?.on_failure_adapter) {
      roleYamlObj['on_failure_adapter'] =
        input.on_failure_adapter ?? existingRole?.on_failure_adapter;
    }
    if (input.result_schema) {
      roleYamlObj['result_schema'] = input.result_schema;
    } else if (existingRole?.result_schema) {
      roleYamlObj['result_schema'] = existingRole.result_schema;
    }

    // Validate before writing
    RoleEntrySchema.parse(roleYamlObj);

    const roleDir = path.join(this.userRolesDir, input.group, input.name);
    const canonicalId = `${input.group}/${input.name}`;
    const resolvedTools = new Set((roleYamlObj['tools'] as string[] | undefined) ?? []);
    const resolvedSkills = (roleYamlObj['skills'] as string[] | undefined) ?? [];
    const fallbackRoleDir = existingRole?.source === 'builtin' || existingRole?.source === 'user_override'
      ? path.join(this.builtinRolesDir, input.group, input.name)
      : undefined;
    let totalSkillBytes = 0;
    for (const skillRef of resolvedSkills) {
      const loaded = resolveAndLoadRoleSkill({
        roleId: canonicalId,
        ref: skillRef,
        roleDir,
        fallbackRoleDir,
        projectRoot: this.config.projectRoot,
        builtinSharedSkillsDir: this.builtinSharedSkillsDir,
        userSkillsDir: this.userSkillsDir,
      });
      if (loaded.required_tools && loaded.required_tools.length > 0) {
        const missing = loaded.required_tools.filter((tool) => !resolvedTools.has(tool));
        if (missing.length > 0) {
          throw new Error(
            `Role '${canonicalId}' skill '${loaded.id ?? skillRef}' requires missing tool(s): ${missing.join(', ')}`,
          );
        }
      }
      totalSkillBytes += Buffer.byteLength(loaded.content, 'utf8');
      if (totalSkillBytes > MAX_ROLE_SKILLS_TOTAL_BYTES) {
        throw new Error(
          `Role '${canonicalId}' combined skills exceed max budget (${totalSkillBytes} > ${MAX_ROLE_SKILLS_TOTAL_BYTES} bytes)`,
        );
      }
    }

    await fsp.mkdir(roleDir, { recursive: true });
    await fsp.writeFile(path.join(roleDir, 'role.yaml'), stringifyYaml(roleYamlObj), 'utf8');
    await fsp.writeFile(path.join(roleDir, 'SOUL.md'), `${soulText}\n`, 'utf8');

    // Sync explicit enabled override if present in overrides.yaml
    const ov = await this.readOverrides();
    let ovChanged = false;
    if (canonicalId in ov.roles || input.enabled !== undefined) {
      const cur = normalizeOverrideEntry(ov.roles[canonicalId]);
      if (cur.deleted !== undefined || input.enabled !== undefined) {
        ov.roles[canonicalId] = {
          ...(input.enabled !== undefined ? { enabled: input.enabled } : cur.enabled !== undefined ? { enabled: cur.enabled } : {}),
          deleted: false,
        };
        ovChanged = true;
      }
    }
    if (ov.groups[input.group] && normalizeOverrideEntry(ov.groups[input.group]).deleted) {
      ov.groups[input.group] = { enabled: true, deleted: false };
      ovChanged = true;
    }
    if (ovChanged) await this.writeOverrides(ov);

    const refreshed = this.loadRegistry();
    const saved = refreshed.get(canonicalId);
    if (!saved) throw new Error(`Failed to reload saved role '${canonicalId}'`);
    return saved;
  }

  public async setRoleEnabled(
    idOrShortName: string,
    enabled: boolean,
  ): Promise<RoleDefinition> {
    const reg = this.loadRegistry();
    const ov = await this.readOverrides();
    const role = reg.resolve(idOrShortName);
    if (!role) {
      const rawId = idOrShortName.trim();
      if (rawId.includes('/') && normalizeOverrideEntry(ov.roles[rawId]).deleted) {
        ov.roles[rawId] = { enabled, deleted: false };
        await this.writeOverrides(ov);
        const restored = this.loadRegistry().get(rawId);
        if (!restored) throw new Error(`Unknown role '${idOrShortName}'`);
        return restored;
      }
      throw new Error(`Unknown role '${idOrShortName}'`);
    }
    ov.roles[role.id] = { enabled, deleted: false };
    await this.writeOverrides(ov);

    const refreshed = this.loadRegistry();
    return refreshed.get(role.id)!;
  }

  public async deleteOrRevertRole(
    groupId: string,
    roleName: string,
  ): Promise<{ action: 'deleted' | 'reverted'; id: string; tombstoned?: boolean }> {
    assertValidSlug('group id', groupId);
    assertValidSlug('role name', roleName);
    const canonicalId = `${groupId}/${roleName}`;
    const userRoleDir = path.join(this.userRolesDir, groupId, roleName);
    const builtinRoleDir = path.join(this.builtinRolesDir, groupId, roleName);
    const hasBuiltin = fs.existsSync(path.join(builtinRoleDir, 'role.yaml'));
    const hasUser = fs.existsSync(userRoleDir);
    const ov = await this.readOverrides();

    if (!hasUser && !hasBuiltin) {
      if (normalizeOverrideEntry(ov.roles[canonicalId]).deleted === true) {
        return { action: 'deleted', id: canonicalId, tombstoned: true };
      }
      const err = new Error(`Role '${canonicalId}' not found`) as Error & { code?: string };
      err.code = 'role_not_found';
      throw err;
    }

    if (hasUser) {
      await fsp.rm(userRoleDir, { recursive: true, force: true });
    }
    if (hasBuiltin) {
      ov.roles[canonicalId] = { enabled: false, deleted: true };
      await this.writeOverrides(ov);
      return { action: 'deleted', id: canonicalId, tombstoned: true };
    }
    delete ov.roles[canonicalId];
    await this.writeOverrides(ov);
    return { action: 'deleted', id: canonicalId, tombstoned: false };
  }

  public async restoreDefaultRole(groupId: string, roleName: string): Promise<{ restored: boolean; id: string }> {
    assertValidSlug('group id', groupId);
    assertValidSlug('role name', roleName);
    const canonicalId = `${groupId}/${roleName}`;
    const userRoleDir = path.join(this.userRolesDir, groupId, roleName);
    const builtinRoleDir = path.join(this.builtinRolesDir, groupId, roleName);
    if (!fs.existsSync(path.join(builtinRoleDir, 'role.yaml'))) {
      const err = new Error(`Role '${canonicalId}' is not a built-in role and has no default to restore`) as Error & { code?: string };
      err.code = 'not_builtin_role';
      throw err;
    }
    if (fs.existsSync(userRoleDir)) {
      await fsp.rm(userRoleDir, { recursive: true, force: true });
    }
    const ov = await this.readOverrides();
    delete ov.roles[canonicalId];
    await this.writeOverrides(ov);
    return { restored: true, id: canonicalId };
  }

  public async restoreDefaultGroup(groupId: string): Promise<{ restored: boolean; id: string }> {
    assertValidSlug('group id', groupId);
    if (
      !fs.existsSync(path.join(this.builtinRolesDir, groupId, 'group.yaml')) &&
      !fs.existsSync(path.join(this.userRolesDir, groupId, 'group.yaml'))
    ) {
      const err = new Error(`Role group '${groupId}' not found`) as Error & { code?: string };
      err.code = 'group_not_found';
      throw err;
    }
    const ov = await this.readOverrides();
    delete ov.groups[groupId];
    await this.writeOverrides(ov);
    return { restored: true, id: groupId };
  }

  public async bindWorkerToGroup(
    input: {
      groupId: string;
      workerRef: string;
      setDefault?: boolean;
      unbind?: boolean;
    },
    workerRegistry?: WorkerRegistry,
  ): Promise<{ id: string; default_allowed_workers: string[]; default_worker: string | null; path: string }> {
    const groupId = input.groupId.trim();
    assertValidSlug('group id', groupId);
    const normalizedRef = normalizeWorkerRef(input.workerRef);
    const parsed = parseWorkerRef(normalizedRef);
    if (!input.unbind && parsed.kind === 'external' && workerRegistry) {
      const existing = workerRegistry.getWorker(parsed.workerId);
      if (!existing) {
        throw new Error(`External worker '${parsed.workerId}' is not registered in workers.yaml`);
      }
    }

    const reg = this.loadRegistry();
    const existingGroup = reg.getGroup(groupId);
    if (!existingGroup) {
      throw new Error(`Role group '${groupId}' not found`);
    }

    const userGroupDir = path.join(this.userRolesDir, groupId);
    const userGroupYamlPath = path.join(userGroupDir, 'group.yaml');
    let manifest: Record<string, unknown> = {};
    if (fs.existsSync(userGroupYamlPath)) {
      const raw = parseYaml(await fsp.readFile(userGroupYamlPath, 'utf-8'));
      if (raw && typeof raw === 'object') {
        manifest = { ...(raw as Record<string, unknown>) };
      }
    }
    if (!manifest['id']) manifest['id'] = existingGroup.id;
    if (!manifest['title']) manifest['title'] = existingGroup.title;
    if (manifest['description'] === undefined && existingGroup.description) {
      manifest['description'] = existingGroup.description;
    }
    if (manifest['enabled'] === undefined) manifest['enabled'] = existingGroup.enabled;
    if (manifest['default_adapter'] === undefined && existingGroup.default_adapter) {
      manifest['default_adapter'] = existingGroup.default_adapter;
    }
    if (manifest['default_capability'] === undefined && existingGroup.default_capability !== undefined) {
      manifest['default_capability'] = existingGroup.default_capability;
    }
    if (manifest['default_sandbox_profile'] === undefined && existingGroup.default_sandbox_profile) {
      manifest['default_sandbox_profile'] = existingGroup.default_sandbox_profile;
    }

    const currentAllowedRaw = Array.isArray(manifest['default_allowed_workers'])
      ? (manifest['default_allowed_workers'] as string[]).map((w) => normalizeWorkerRef(String(w)))
      : existingGroup.default_allowed_workers && existingGroup.default_allowed_workers.length > 0
        ? existingGroup.default_allowed_workers.map((w) => normalizeWorkerRef(w))
        : [
            normalizeWorkerRef(
              existingGroup.default_worker ??
                (existingGroup.default_adapter ? `builtin:${existingGroup.default_adapter}` : 'builtin:generic_agent'),
            ),
          ];
    let nextAllowed = [...new Set(currentAllowedRaw)];
    let nextDefault: string | null =
      typeof manifest['default_worker'] === 'string' && manifest['default_worker'].trim()
        ? normalizeWorkerRef(manifest['default_worker'])
        : existingGroup.default_worker
          ? normalizeWorkerRef(existingGroup.default_worker)
          : nextAllowed[0] ?? null;

    if (input.unbind) {
      nextAllowed = nextAllowed.filter((w) => w !== normalizedRef);
      if (nextDefault === normalizedRef) {
        nextDefault = nextAllowed[0] ?? null;
      }
    } else {
      if (!nextAllowed.includes(normalizedRef)) {
        nextAllowed.push(normalizedRef);
      }
      if (input.setDefault) {
        nextDefault = normalizedRef;
      } else if (!nextDefault) {
        nextDefault = nextAllowed[0] ?? normalizedRef;
      }
    }

    if (nextAllowed.length > 0) {
      manifest['default_allowed_workers'] = nextAllowed;
    } else {
      delete manifest['default_allowed_workers'];
    }
    if (nextDefault) {
      manifest['default_worker'] = nextDefault;
    } else {
      delete manifest['default_worker'];
    }

    GroupManifestSchema.parse(manifest);
    await fsp.mkdir(userGroupDir, { recursive: true });
    await fsp.writeFile(userGroupYamlPath, stringifyYaml(manifest), 'utf-8');
    // Re-validate full registry after writing user overlay
    this.loadRegistry();

    return {
      id: groupId,
      default_allowed_workers: nextAllowed,
      default_worker: nextDefault,
      path: userGroupYamlPath,
    };
  }

  public async bindWorkerToRole(
    input: {
      roleId: string;
      workerRef: string;
      setDefault?: boolean;
      unbind?: boolean;
    },
    workerRegistry?: WorkerRegistry,
  ): Promise<{ id: string; allowed_workers: string[]; default_worker: string; path: string }> {
    const normalizedRef = normalizeWorkerRef(input.workerRef);
    const parsed = parseWorkerRef(normalizedRef);
    if (!input.unbind && parsed.kind === 'external' && workerRegistry) {
      const existing = workerRegistry.getWorker(parsed.workerId);
      if (!existing) {
        throw new Error(`External worker '${parsed.workerId}' is not registered in workers.yaml`);
      }
    }

    const reg = this.loadRegistry();
    const role = reg.get(input.roleId.trim());
    if (!role) {
      throw new Error(`Role '${input.roleId}' not found`);
    }

    const currentAllowed = getRoleAllowedWorkers(role);
    let nextAllowed = [...currentAllowed];
    let nextDefault = getRoleDefaultWorkerRef(role);

    if (input.unbind) {
      nextAllowed = nextAllowed.filter((w) => w !== normalizedRef);
      if (nextAllowed.length === 0) {
        throw new Error(`Cannot unbind the last remaining worker '${normalizedRef}' from role '${role.id}'`);
      }
      if (nextDefault === normalizedRef) {
        nextDefault = nextAllowed[0]!;
      }
    } else {
      if (!nextAllowed.includes(normalizedRef)) {
        nextAllowed.push(normalizedRef);
      }
      if (input.setDefault) {
        nextDefault = normalizedRef;
      }
    }

    const userRoleDir = path.join(this.userRolesDir, role.group, role.name);
    const userRoleYamlPath = path.join(userRoleDir, 'role.yaml');
    let rawYaml: Record<string, unknown> = {};
    if (fs.existsSync(userRoleYamlPath)) {
      const loaded = parseYaml(await fsp.readFile(userRoleYamlPath, 'utf-8'));
      if (loaded && typeof loaded === 'object') {
        rawYaml = { ...(loaded as Record<string, unknown>) };
      }
    } else {
      rawYaml = {
        description: role.description,
        enabled: role.enabled,
        adapter: role.adapter,
        ...(role.worker_id ? { worker_id: role.worker_id } : {}),
        capability: role.capability,
        data_policy: role.data_policy,
        sandbox_profile: role.sandbox_profile,
        write_access: role.write_access,
        permission_tier: role.permission_tier ?? 'read',
        tools: [...role.tools],
        ...(role.mcp_tools.length > 0 ? { mcp_tools: role.mcp_tools } : {}),
        ...(role.skills.length > 0 ? { skills: [...role.skills] } : {}),
        timeout_seconds: role.timeout_seconds,
        max_turns: role.max_turns,
        idempotent: role.idempotent,
        max_retries: role.max_retries,
        result_schema: role.result_schema,
      };
    }

    rawYaml['allowed_workers'] = nextAllowed;
    rawYaml['default_worker'] = nextDefault;

    RoleEntrySchema.parse(rawYaml);
    await fsp.mkdir(userRoleDir, { recursive: true });
    await fsp.writeFile(userRoleYamlPath, stringifyYaml(rawYaml), 'utf-8');
    // Preserve SOUL.md in user override dir if not present yet
    const userSoulPath = path.join(userRoleDir, 'SOUL.md');
    if (!fs.existsSync(userSoulPath) && role.soulContent) {
      await fsp.writeFile(userSoulPath, role.soulContent, 'utf-8');
    }
    this.loadRegistry();

    return {
      id: role.id,
      allowed_workers: nextAllowed,
      default_worker: nextDefault,
      path: userRoleYamlPath,
    };
  }

  public async bindWorkerToTargets(
    input: {
      workerRef: string;
      groups?: string[];
      roles?: string[];
      setDefault?: boolean;
      unbind?: boolean;
    },
    workerRegistry?: WorkerRegistry,
  ): Promise<{
    worker_ref: string;
    action: 'bind' | 'unbind';
    set_default: boolean;
    updated_groups: Array<{ id: string; default_allowed_workers: string[]; default_worker: string | null; path: string }>;
    updated_roles: Array<{ id: string; allowed_workers: string[]; default_worker: string; path: string }>;
  }> {
    const normalizedRef = normalizeWorkerRef(input.workerRef);
    const groups = [...new Set((input.groups ?? []).map((g) => g.trim()).filter(Boolean))];
    const roles = [...new Set((input.roles ?? []).map((r) => r.trim()).filter(Boolean))];
    if (groups.length === 0 && roles.length === 0) {
      throw new Error('At least one group or role target must be specified');
    }

    const updated_groups: Array<{ id: string; default_allowed_workers: string[]; default_worker: string | null; path: string }> = [];
    for (const groupId of groups) {
      updated_groups.push(
        await this.bindWorkerToGroup(
          { groupId, workerRef: normalizedRef, setDefault: input.setDefault, unbind: input.unbind },
          workerRegistry,
        ),
      );
    }

    const updated_roles: Array<{ id: string; allowed_workers: string[]; default_worker: string; path: string }> = [];
    for (const roleId of roles) {
      updated_roles.push(
        await this.bindWorkerToRole(
          { roleId, workerRef: normalizedRef, setDefault: input.setDefault, unbind: input.unbind },
          workerRegistry,
        ),
      );
    }

    return {
      worker_ref: normalizedRef,
      action: input.unbind ? 'unbind' : 'bind',
      set_default: Boolean(input.setDefault && !input.unbind),
      updated_groups,
      updated_roles,
    };
  }

  public validateAll(mcpPool?: McpClientPool, workerRegistry?: WorkerRegistry): {
    ok: boolean;
    groupsCount: number;
    rolesCount: number;
    errors: string[];
  } {
    const errors: string[] = [];
    try {
      const reg = this.loadRegistry();
      for (const role of reg.listAll()) {
        if (role.capability && !this.config.capabilityBindings[role.capability]) {
          errors.push(
            `Role '${role.id}' references capability '${role.capability}' missing from profile '${this.config.profileName}'`,
          );
        }
        if (mcpPool && role.mcp_tools.length > 0) {
          try {
            mcpPool.assertRoleBindingsAllowed(role);
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        if (workerRegistry && role.adapter === 'cli_worker') {
          try {
            workerRegistry.assertRoleWorkerAllowed(role);
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
      return {
        ok: errors.length === 0,
        groupsCount: reg.listGroups().length,
        rolesCount: reg.listAll().length,
        errors,
      };
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return { ok: false, groupsCount: 0, rolesCount: 0, errors };
    }
  }
}
