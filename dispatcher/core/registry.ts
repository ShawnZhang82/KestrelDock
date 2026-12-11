import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { RoleDefinition } from './types.js';

const PipelineStepSchema = z.object({
  tool: z.string().min(1),
  args: z.record(z.unknown()).optional(),
});

const RoleEntrySchema = z.object({
  enabled: z.boolean().default(true),
  adapter: z.enum(['pi_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage']),
  capability: z.string().min(1).nullable().default(null),
  data_policy: z.enum(['local_only', 'cloud_allowed']).default('local_only'),
  pre_pipeline: z.array(PipelineStepSchema).default([]),
  post_pipeline: z.array(PipelineStepSchema).default([]),
  tool_command_profile: z.string().min(1).optional(),
  on_failure_adapter: z
    .enum(['pi_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage'])
    .optional(),
  soul: z.string().min(1),
  skill_mode: z.literal('explicit_only').default('explicit_only'),
  skills: z.array(z.string().min(1)).default([]),
  tools: z.array(z.string().min(1)).default([]),
  sandbox_profile: z
    .enum(['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net'])
    .default('readonly_local_only'),
  write_access: z.enum(['none', 'artifacts_only', 'isolated_worktree']).default('none'),
  allow_nested_subagents: z.boolean().default(false),
  idempotent: z.boolean().default(true),
  max_retries: z.number().int().min(0).max(5).default(1),
  timeout_seconds: z.number().int().min(5).max(3600).default(180),
  max_turns: z.number().int().min(1).max(30).default(4),
  result_schema: z.string().min(1),
});

const RegistryFileSchema = z.object({
  version: z.literal(3),
  roles: z.record(z.string().min(1), RoleEntrySchema),
});

export class RoleRegistry {
  private readonly roles = new Map<string, RoleDefinition>();
  private readonly schemas = new Map<string, Record<string, unknown>>();
  public readonly registryHash: string;

  constructor(
    roles: Map<string, RoleDefinition>,
    schemas: Map<string, Record<string, unknown>>,
    registryHash: string,
  ) {
    this.roles = roles;
    this.schemas = schemas;
    this.registryHash = registryHash;
  }

  public static load(projectRoot: string, registryPath: string): RoleRegistry {
    if (!fs.existsSync(registryPath)) {
      throw new Error(`Role registry not found at ${registryPath}`);
    }
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed = RegistryFileSchema.parse(parseYaml(raw));

    const roles = new Map<string, RoleDefinition>();
    const schemas = new Map<string, Record<string, unknown>>();
    const overallHasher = createHash('sha256').update(raw);

    for (const [roleName, entry] of Object.entries(parsed.roles)) {
      const soulPath = path.resolve(projectRoot, entry.soul);
      if (!fs.existsSync(soulPath)) {
        throw new Error(`Role '${roleName}' SOUL file not found: ${soulPath}`);
      }
      const soulContent = fs.readFileSync(soulPath, 'utf8').trim();

      const skillContents: Array<{ path: string; content: string }> = [];
      for (const relSkill of entry.skills) {
        const resolved = path.resolve(projectRoot, relSkill);
        const skillFile =
          fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
            ? path.join(resolved, 'SKILL.md')
            : resolved;
        if (!fs.existsSync(skillFile)) {
          throw new Error(
            `Role '${roleName}' explicit skill not found: ${skillFile}`,
          );
        }
        skillContents.push({
          path: relSkill,
          content: fs.readFileSync(skillFile, 'utf8').trim(),
        });
      }

      const schemaPath = path.resolve(projectRoot, entry.result_schema);
      if (!fs.existsSync(schemaPath)) {
        throw new Error(
          `Role '${roleName}' result_schema not found: ${schemaPath}`,
        );
      }
      const schemaRaw = fs.readFileSync(schemaPath, 'utf8');
      const schemaJson = JSON.parse(schemaRaw) as Record<string, unknown>;
      schemas.set(roleName, schemaJson);

      const roleHasher = createHash('sha256')
        .update(JSON.stringify(entry))
        .update('\n---SOUL---\n')
        .update(soulContent)
        .update('\n---SCHEMA---\n')
        .update(schemaRaw);
      for (const sk of skillContents) {
        roleHasher.update('\n---SKILL---\n').update(sk.path).update(sk.content);
      }
      const configHash = roleHasher.digest('hex');
      overallHasher.update(roleName).update(configHash);

      roles.set(roleName, {
        name: roleName,
        enabled: entry.enabled,
        adapter: entry.adapter,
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
        sandbox_profile: entry.sandbox_profile,
        write_access: entry.write_access,
        allow_nested_subagents: entry.allow_nested_subagents,
        idempotent: entry.idempotent,
        max_retries: entry.max_retries,
        timeout_seconds: entry.timeout_seconds,
        max_turns: entry.max_turns,
        result_schema: entry.result_schema,
        configHash,
      });
    }

    return new RoleRegistry(roles, schemas, overallHasher.digest('hex'));
  }

  public get(name: string): RoleDefinition | undefined {
    return this.roles.get(name);
  }

  public requireEnabled(name: string): RoleDefinition {
    const role = this.roles.get(name);
    if (!role) {
      throw new Error(`Unknown role '${name}'. Registered roles: ${this.listNames().join(', ')}`);
    }
    if (!role.enabled) {
      throw new Error(`Role '${name}' is registered but currently disabled in registry.yaml`);
    }
    return role;
  }

  public getSchema(name: string): Record<string, unknown> {
    const schema = this.schemas.get(name);
    if (!schema) {
      throw new Error(`Missing JSON schema for role '${name}'`);
    }
    return schema;
  }

  public listAll(): RoleDefinition[] {
    return Array.from(this.roles.values());
  }

  public listNames(): string[] {
    return Array.from(this.roles.keys());
  }
}
