import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import {
  DeploymentProfileOwnerSchema,
  DeploymentSecretReferenceSchema,
  type DeploymentProfileOwner,
  type DeploymentProfileV1,
} from './deployment-profile.js';

export const CUSTOM_DEPLOYMENT_STRATEGY_SCHEMA_VERSION = 1 as const;

const STRATEGY_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Closed allowlist of bounded, non-shell lifecycle checks a custom strategy may request.
 * Arbitrary shell/SSH commands are strictly forbidden.
 */
export const ALLOWED_STRATEGY_LIFECYCLE_HOOKS = [
  'verify_disk_headroom',
  'verify_service_unit',
  'verify_health_endpoint',
  'verify_port_binding',
  'verify_node_runtime_version',
] as const;

export const CustomDeploymentStrategyV1Schema = z.object({
  schema_version: z.literal(CUSTOM_DEPLOYMENT_STRATEGY_SCHEMA_VERSION),
  id: z.string().regex(STRATEGY_ID_RE),
  version: z.string().regex(SEMVER_RE),
  owner: DeploymentProfileOwnerSchema,
  base_adapter: z.enum(['linux_systemd', 'macos_launchd', 'windows_scheduled_task', 'container_runtime']),
  description: z.string().min(1).max(300),
  status: z.enum(['draft', 'validated', 'approved', 'deprecated']),
  declared_permissions: z.array(z.enum(['deploy', 'read_health', 'verify_artifact'])).min(1).max(8),
  sandboxed: z.literal(true),
  /** Core safety invariants are immutable and can never be weakened by a custom strategy. */
  invariants: z.object({
    require_node_authorization: z.literal(true),
    require_artifact_sha256: z.literal(true),
    require_health_gate: z.literal(true),
    require_auto_rollback: z.literal(true),
    require_audit: z.literal(true),
  }).strict(),
  overrides: z.object({
    health_check_timeout_sec: z.number().int().min(5).max(300).default(30),
    health_check_retries: z.number().int().min(1).max(10).default(3),
    pre_activate_hooks: z.array(z.enum(ALLOWED_STRATEGY_LIFECYCLE_HOOKS)).max(5).default([]),
    post_activate_hooks: z.array(z.enum(ALLOWED_STRATEGY_LIFECYCLE_HOOKS)).max(5).default([]),
  }).strict(),
  secret_refs: z.array(DeploymentSecretReferenceSchema).max(8).default([]),
  approved_by: z.string().min(1).max(128).optional(),
  approved_at: z.string().min(1).optional(),
  approved_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

const CustomDeploymentStrategyFileV1Schema = z.object({
  schema_version: z.literal(CUSTOM_DEPLOYMENT_STRATEGY_SCHEMA_VERSION),
  strategies: z.record(z.string(), CustomDeploymentStrategyV1Schema),
}).strict();

export type CustomDeploymentStrategyV1 = z.infer<typeof CustomDeploymentStrategyV1Schema>;

export function fingerprintDeploymentStrategy(strategy: CustomDeploymentStrategyV1): string {
  const { status: _s, approved_by: _b, approved_at: _a, approved_fingerprint: _f, ...canonical } = strategy;
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export interface StrategyEvaluationResult {
  eligible: boolean;
  reasonCode?:
    | 'strategy_not_found'
    | 'strategy_owner_mismatch'
    | 'strategy_not_approved'
    | 'strategy_fingerprint_mismatch'
    | 'strategy_adapter_mismatch';
}

export function evaluateCustomDeploymentStrategy(
  strategy: CustomDeploymentStrategyV1 | undefined,
  context: {
    requester: DeploymentProfileOwner;
    targetProfile: DeploymentProfileV1;
  },
): StrategyEvaluationResult {
  if (!strategy) return { eligible: false, reasonCode: 'strategy_not_found' };
  if (strategy.owner.scope !== context.requester.scope) {
    return { eligible: false, reasonCode: 'strategy_owner_mismatch' };
  }
  if (
    strategy.owner.scope === 'tenant' &&
    context.requester.scope === 'tenant' &&
    strategy.owner.tenant_id !== context.requester.tenant_id
  ) {
    return { eligible: false, reasonCode: 'strategy_owner_mismatch' };
  }
  if (strategy.status !== 'approved') {
    return { eligible: false, reasonCode: 'strategy_not_approved' };
  }
  const currentFingerprint = fingerprintDeploymentStrategy(strategy);
  if (!strategy.approved_fingerprint || strategy.approved_fingerprint !== currentFingerprint) {
    return { eligible: false, reasonCode: 'strategy_fingerprint_mismatch' };
  }
  if (strategy.base_adapter !== context.targetProfile.adapter) {
    return { eligible: false, reasonCode: 'strategy_adapter_mismatch' };
  }
  return { eligible: true };
}

/**
 * Atomic 0600 YAML store for tenant-scoped Custom Deployment Strategies (P13.8.6).
 */
export class DeploymentStrategyStore {
  public readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private readFile(): Record<string, CustomDeploymentStrategyV1> {
    if (!fs.existsSync(this.filePath)) return {};
    const parsed = CustomDeploymentStrategyFileV1Schema.parse(
      parseYaml(fs.readFileSync(this.filePath, 'utf8')) ?? { schema_version: 1, strategies: {} },
    );
    return parsed.strategies;
  }

  private async writeFile(strategies: Record<string, CustomDeploymentStrategyV1>): Promise<void> {
    const validated = CustomDeploymentStrategyFileV1Schema.parse({
      schema_version: 1,
      strategies,
    });
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fsp.writeFile(tempPath, stringifyYaml(validated), { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tempPath, this.filePath);
  }

  private keyFor(id: string, version: string): string {
    return `${id}@${version}`;
  }

  public listStrategies(requester: DeploymentProfileOwner): CustomDeploymentStrategyV1[] {
    const all = Object.values(this.readFile());
    return all
      .filter((s) => {
        if (requester.scope === 'platform') return true;
        return s.owner.scope === 'tenant' && s.owner.tenant_id === requester.tenant_id;
      })
      .sort((a, b) => this.keyFor(a.id, a.version).localeCompare(this.keyFor(b.id, b.version)));
  }

  public getStrategy(
    id: string,
    version: string,
    requester: DeploymentProfileOwner,
  ): CustomDeploymentStrategyV1 | undefined {
    const found = this.readFile()[this.keyFor(id, version)];
    if (!found) return undefined;
    if (
      requester.scope === 'tenant' &&
      (found.owner.scope !== 'tenant' || found.owner.tenant_id !== requester.tenant_id)
    ) {
      return undefined;
    }
    return found;
  }

  public async saveStrategy(raw: unknown): Promise<CustomDeploymentStrategyV1> {
    const parsed = CustomDeploymentStrategyV1Schema.parse(raw);
    if (parsed.status === 'approved') {
      throw new Error('Strategies must be created as draft/validated and approved explicitly via approveStrategy()');
    }
    const strategies = this.readFile();
    strategies[this.keyFor(parsed.id, parsed.version)] = {
      ...parsed,
      approved_by: undefined,
      approved_at: undefined,
      approved_fingerprint: undefined,
    };
    await this.writeFile(strategies);
    return strategies[this.keyFor(parsed.id, parsed.version)]!;
  }

  public async approveStrategy(params: {
    id: string;
    version: string;
    expectedFingerprint: string;
    approverId: string;
    requester: DeploymentProfileOwner;
  }): Promise<CustomDeploymentStrategyV1> {
    const strategies = this.readFile();
    const key = this.keyFor(params.id, params.version);
    const existing = strategies[key];
    if (!existing) throw new Error(`Strategy '${key}' not found`);
    if (
      params.requester.scope === 'tenant' &&
      (existing.owner.scope !== 'tenant' || existing.owner.tenant_id !== params.requester.tenant_id)
    ) {
      throw new Error(`Strategy '${key}' owner mismatch`);
    }
    const fingerprint = fingerprintDeploymentStrategy(existing);
    if (fingerprint !== params.expectedFingerprint) {
      throw new Error('Strategy fingerprint mismatch; re-validate before approving');
    }
    const approved: CustomDeploymentStrategyV1 = {
      ...existing,
      status: 'approved',
      approved_by: params.approverId,
      approved_at: new Date().toISOString(),
      approved_fingerprint: fingerprint,
    };
    strategies[key] = approved;
    await this.writeFile(strategies);
    return approved;
  }
}
