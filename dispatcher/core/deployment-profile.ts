import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { ComputeNodeConfig } from './types.js';

export const DEPLOYMENT_PROFILE_SCHEMA_VERSION = 1 as const;
export const DEPLOYMENT_PROFILE_MAX_AGE_MS = 60_000;

export type DeploymentPlatformOs = 'linux' | 'macos' | 'windows';

export const WINDOWS_USER_INSTALL_ROOT_PREFIX = '%LOCALAPPDATA%\\';

/**
 * Returns a platform-native, safe installation root for newly managed nodes.
 * On Windows, per-user Scheduled Task installs default to `%LOCALAPPDATA%\KestrelDock`
 * so non-admin nodes can stage and switch releases without UAC elevation.
 * Elevated/SYSTEM installs may explicitly configure `C:\ProgramData\KestrelDock`.
 */
export function getDefaultDeploymentInstallRoot(platform: DeploymentPlatformOs): string {
  return platform === 'windows'
    ? `${WINDOWS_USER_INSTALL_ROOT_PREFIX}KestrelDock`
    : '/opt/kestreldock';
}

/**
 * Existing profiles may contain the legacy sentinel "global-npm". Preserve
 * only roots accepted by the corresponding platform adapter; callers can
 * migrate unsafe legacy defaults without weakening adapter path checks.
 * On Windows, only concrete absolute drive-letter paths or the strictly
 * allowlisted `%LOCALAPPDATA%\<segments>` prefix are accepted.
 */
export function isSafeDeploymentInstallRoot(platform: DeploymentPlatformOs, value: string): boolean {
  if (!value || value.includes('..')) return false;
  if (platform === 'windows') {
    let remainder: string;
    if (value.startsWith(WINDOWS_USER_INSTALL_ROOT_PREFIX)) {
      remainder = value.slice(WINDOWS_USER_INSTALL_ROOT_PREFIX.length);
    } else {
      const drive = value.slice(0, 2);
      if (!/^[A-Za-z]:$/.test(drive) || !value.startsWith(drive + path.win32.sep)) return false;
      remainder = value.slice(3);
    }
    const segments = remainder.split(path.win32.sep);
    return segments.length > 0 && segments.every((segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..' && /^[A-Za-z0-9_. -]+$/.test(segment),
    );
  }
  return path.posix.isAbsolute(value) && /^[A-Za-z0-9_./:-]+$/.test(value);
}

export function resolveDeploymentInstallRoot(
  platform: DeploymentPlatformOs,
  existing?: string,
): { path: string; source: 'existing' | 'migrated' | 'default' } {
  if (existing && isSafeDeploymentInstallRoot(platform, existing)) {
    return { path: existing, source: 'existing' };
  }
  return {
    path: getDefaultDeploymentInstallRoot(platform),
    source: existing ? 'migrated' : 'default',
  };
}


const NODE_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const SECRET_REF = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[A-Za-z0-9._:/-]{1,240}$/;

export const DeploymentProfileOwnerSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('platform') }).strict(),
  z.object({ scope: z.literal('tenant'), tenant_id: z.string().regex(TENANT_ID) }).strict(),
]);

export const DeploymentSecretReferenceSchema = z.object({
  purpose: z.enum(['transport_credential', 'ssh_identity', 'ssh_host_key', 'artifact_signing_key']),
  provider: z.enum(['vault', 'os_keychain', 'environment']),
  ref: z.string().regex(SECRET_REF),
}).strict().superRefine((value, context) => {
  const expectedPrefix = value.provider === 'vault' ? 'vault://'
    : value.provider === 'os_keychain' ? 'keychain://' : 'env://';
  if (!value.ref.startsWith(expectedPrefix)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ref'], message: 'Secret reference scheme must match its protected provider.' });
  }
});

export const DeploymentMaintenanceWindowSchema = z.object({
  days_of_week: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start_hour_utc: z.number().int().min(0).max(23),
  end_hour_utc: z.number().int().min(1).max(24),
}).strict().superRefine((win, context) => {
  if (win.end_hour_utc <= win.start_hour_utc) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['end_hour_utc'],
      message: 'end_hour_utc must be greater than start_hour_utc.',
    });
  }
});

export const DeploymentUpgradePolicySchema = z.object({
  mode: z.enum(['disabled', 'plan_only', 'opt_in']).default('plan_only'),
  maintenance_windows: z.array(DeploymentMaintenanceWindowSchema).max(7).default([]),
  reconnect_backoff_seconds: z.number().int().min(30).max(86_400).default(300),
  drain_timeout_seconds: z.number().int().min(0).max(3_600).default(120),
  canary_first: z.boolean().default(true),
  auto_pause_on_failure: z.boolean().default(true),
}).strict();

export const DeploymentProfileV1Schema = z.object({
  schema_version: z.literal(DEPLOYMENT_PROFILE_SCHEMA_VERSION),
  node_id: z.string().regex(NODE_ID),
  owner: DeploymentProfileOwnerSchema,
  deploy_enabled: z.boolean(),
  purpose: z.enum(['development', 'test', 'staging', 'production']),
  platform: z.object({
    os: z.enum(['linux', 'macos', 'windows']),
    architecture: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/),
    runtime: z.string().regex(/^[A-Za-z0-9._-]{1,48}$/),
  }).strict(),
  adapter: z.enum(['linux_systemd', 'macos_launchd', 'windows_scheduled_task', 'container_runtime', 'generic_agent']),
  channel: z.enum(['stable', 'beta', 'canary', 'development']),
  install: z.object({
    service_name: z.string().min(1).max(128),
    service_manager: z.enum(['systemd', 'launchd', 'scheduled_task', 'container_runtime', 'agent']),
    install_root: z.string().min(1).max(512),
    node_executable: z.string().regex(/^(?:\/[A-Za-z0-9_./-]{1,255}|[A-Za-z]:\\[A-Za-z0-9_. \\/-]{1,255})$/).optional(),
  }).strict(),
  secret_refs: z.array(DeploymentSecretReferenceSchema).max(16),
  upgrade_policy: DeploymentUpgradePolicySchema.optional(),
}).strict().superRefine((profile, context) => {
  if ((profile.purpose === 'development' || !profile.deploy_enabled) && profile.upgrade_policy?.mode === 'opt_in') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['upgrade_policy', 'mode'],
      message: 'Development or deploy-disabled nodes cannot enable opt_in auto-upgrades.',
    });
  }
  if (new Set(profile.secret_refs.map((item) => item.purpose)).size !== profile.secret_refs.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['secret_refs'], message: 'Secret reference purposes must be unique.' });
  }
  if (profile.purpose === 'development' && profile.deploy_enabled) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['deploy_enabled'], message: 'Development-purpose nodes must keep deployment disabled.' });
  }
  if (profile.adapter === 'linux_systemd' && profile.platform.os !== 'linux') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adapter'], message: 'Linux systemd adapter requires a Linux node.' });
  }
  if (profile.adapter === 'macos_launchd' && profile.platform.os !== 'macos') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adapter'], message: 'macOS launchd adapter requires a macOS node.' });
  }
  if (profile.adapter === 'windows_scheduled_task' && profile.platform.os !== 'windows') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adapter'], message: 'Windows scheduled task adapter requires a Windows node.' });
  }
  if (profile.install.node_executable && profile.install.node_executable.includes('..')) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['install', 'node_executable'], message: 'Node executable path must not contain traversal segments.' });
  }
  const expectedServiceManager = profile.adapter === 'linux_systemd' ? 'systemd'
    : profile.adapter === 'macos_launchd' ? 'launchd'
      : profile.adapter === 'windows_scheduled_task' ? 'scheduled_task'
        : profile.adapter === 'container_runtime' ? 'container_runtime' : 'agent';
  if (profile.install.service_manager !== expectedServiceManager) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['install', 'service_manager'], message: 'Service manager must match the selected platform adapter.' });
  }
});

export const DeploymentProfileFileV1Schema = z.object({
  schema_version: z.literal(DEPLOYMENT_PROFILE_SCHEMA_VERSION),
  profiles: z.record(z.string().regex(NODE_ID), DeploymentProfileV1Schema),
}).strict().superRefine((file, context) => {
  for (const [key, profile] of Object.entries(file.profiles)) {
    if (key !== profile.node_id) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['profiles', key, 'node_id'], message: 'Deployment profile key must match its registered node_id.' });
    }
  }
});

export type DeploymentMaintenanceWindow = z.infer<typeof DeploymentMaintenanceWindowSchema>;
export type DeploymentUpgradePolicy = z.infer<typeof DeploymentUpgradePolicySchema>;
export type DeploymentSecretReference = z.infer<typeof DeploymentSecretReferenceSchema>;
export type DeploymentProfileOwner = z.infer<typeof DeploymentProfileOwnerSchema>;
export type DeploymentProfileV1 = z.infer<typeof DeploymentProfileV1Schema>;
export type DeploymentProfileFileV1 = z.infer<typeof DeploymentProfileFileV1Schema>;

export type DeploymentEligibilityReason =
  | 'profile_invalid'
  | 'node_not_registered'
  | 'node_identity_mismatch'
  | 'profile_not_found'
  | 'node_disabled'
  | 'node_readonly'
  | 'connection_unknown'
  | 'connection_stale'
  | 'node_offline'
  | 'deployment_not_enabled'
  | 'owner_scope_mismatch'
  | 'owner_tenant_mismatch';

export interface DeploymentEligibilityResult {
  eligible: boolean;
  reasonCode?: DeploymentEligibilityReason;
}

export function evaluateDeploymentEligibilityV1(
  profileValue: unknown,
  context: {
    registeredNode: ComputeNodeConfig | null | undefined;
    connection: { online: boolean; checkedAt: string } | null | undefined;
    requester: DeploymentProfileOwner;
    nowMs?: number;
  },
): DeploymentEligibilityResult {
  const parsed = DeploymentProfileV1Schema.safeParse(profileValue);
  if (!parsed.success) return { eligible: false, reasonCode: 'profile_invalid' };
  const profile = parsed.data;
  const node = context.registeredNode;
  if (!node) return { eligible: false, reasonCode: 'node_not_registered' };
  if (node.id !== profile.node_id) return { eligible: false, reasonCode: 'node_identity_mismatch' };
  if (!node.enabled) return { eligible: false, reasonCode: 'node_disabled' };
  if (node.readonly_only) return { eligible: false, reasonCode: 'node_readonly' };
  // Authorization must be decided before connectivity checks: disabled or
  // wrong-owner targets must never be probed as a side effect of a deploy call.
  if (!profile.deploy_enabled) return { eligible: false, reasonCode: 'deployment_not_enabled' };
  if (profile.owner.scope !== context.requester.scope) {
    return { eligible: false, reasonCode: 'owner_scope_mismatch' };
  }
  if (profile.owner.scope === 'tenant' && context.requester.scope === 'tenant'
    && profile.owner.tenant_id !== context.requester.tenant_id) {
    return { eligible: false, reasonCode: 'owner_tenant_mismatch' };
  }
  const connection = context.connection;
  if (!connection || typeof connection.online !== 'boolean' || typeof connection.checkedAt !== 'string') {
    return { eligible: false, reasonCode: 'connection_unknown' };
  }
  const checkedAt = Date.parse(connection.checkedAt);
  const now = context.nowMs ?? Date.now();
  if (!Number.isFinite(checkedAt) || !Number.isFinite(now) || checkedAt > now + 30_000
    || now - checkedAt > DEPLOYMENT_PROFILE_MAX_AGE_MS) {
    return { eligible: false, reasonCode: 'connection_stale' };
  }
  if (!connection.online) return { eligible: false, reasonCode: 'node_offline' };
  return { eligible: true };
}

export interface DeploymentProfileRegistryNode {
  id?: string;
  enabled: boolean;
  readonly_only: boolean;
}

export interface DeploymentProfileResolution {
  profile: DeploymentProfileV1 | null;
  reasonCode: 'profile_not_found' | 'node_not_registered' | 'profile_invalid' | null;
}

/**
 * Separate, versioned profile storage. The caller must supply the current Hub
 * registry snapshot (normally NodeFederationManager.listNodes()); this class
 * never maintains or invents a second node inventory.
 */
const deploymentProfileWriteQueues = new Map<string, Promise<void>>();

export class DeploymentProfileStore {
  public readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private readFile(): DeploymentProfileFileV1 {
    if (!fs.existsSync(this.filePath)) {
      return DeploymentProfileFileV1Schema.parse({ schema_version: 1, profiles: {} });
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    return DeploymentProfileFileV1Schema.parse(parseYaml(raw) ?? {});
  }

  private assertRegistered(profile: DeploymentProfileV1, registeredNodes: readonly DeploymentProfileRegistryNode[]): void {
    if (!registeredNodes.some((node) => node.id === profile.node_id)) {
      throw new Error(`Deployment profile node '${profile.node_id}' is not registered`);
    }
  }

  public listProfiles(registeredNodes: readonly DeploymentProfileRegistryNode[]): DeploymentProfileV1[] {
    const file = this.readFile();
    const registeredIds = new Set(registeredNodes.map((node) => node.id).filter((id): id is string => Boolean(id)));
    for (const profile of Object.values(file.profiles)) {
      if (!registeredIds.has(profile.node_id)) {
        throw new Error(`Deployment profile node '${profile.node_id}' is not registered`);
      }
    }
    return Object.values(file.profiles).sort((a, b) => a.node_id.localeCompare(b.node_id));
  }

  public getProfile(nodeId: string, registeredNodes: readonly DeploymentProfileRegistryNode[]): DeploymentProfileV1 | undefined {
    if (!registeredNodes.some((node) => node.id === nodeId)) return undefined;
    return this.listProfiles(registeredNodes).find((profile) => profile.node_id === nodeId);
  }

  public resolveProfile(nodeId: string, registeredNodes: readonly DeploymentProfileRegistryNode[]): DeploymentProfileResolution {
    if (!registeredNodes.some((node) => node.id === nodeId)) {
      return { profile: null, reasonCode: 'node_not_registered' };
    }
    try {
      const profile = this.listProfiles(registeredNodes).find((item) => item.node_id === nodeId);
      return profile
        ? { profile, reasonCode: null }
        : { profile: null, reasonCode: 'profile_not_found' };
    } catch {
      return { profile: null, reasonCode: 'profile_invalid' };
    }
  }

  public async saveProfile(profileValue: unknown, registeredNodes: readonly DeploymentProfileRegistryNode[]): Promise<DeploymentProfileV1> {
    const profile = DeploymentProfileV1Schema.parse(profileValue);
    this.assertRegistered(profile, registeredNodes);
    const write = async (): Promise<void> => {
      const currentProfiles = this.listProfiles(registeredNodes);
      const profiles = { ...Object.fromEntries(currentProfiles.map((item) => [item.node_id, item])), [profile.node_id]: profile };
      const validated = DeploymentProfileFileV1Schema.parse({ schema_version: 1, profiles });
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      await fsp.chmod(path.dirname(this.filePath), 0o700);
      const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
      try {
        handle = await fsp.open(tempPath, 'wx', 0o600);
        await handle.writeFile(stringifyYaml(validated), 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await fsp.rename(tempPath, this.filePath);
        const dirHandle = await fsp.open(path.dirname(this.filePath), 'r');
        try { await dirHandle.sync(); } finally { await dirHandle.close(); }
      } catch (error) {
        if (handle) await handle.close().catch(() => undefined);
        await fsp.rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    };
    const previous = deploymentProfileWriteQueues.get(this.filePath) ?? Promise.resolve();
    const queued = previous.then(write, write);
    const tracked = queued.then(() => undefined, () => undefined);
    deploymentProfileWriteQueues.set(this.filePath, tracked);
    try {
      await queued;
    } finally {
      if (deploymentProfileWriteQueues.get(this.filePath) === tracked) {
        deploymentProfileWriteQueues.delete(this.filePath);
      }
    }
    return profile;
  }
}


/** Resolve from the current registry snapshot and evaluate all deployment gates. */
export function evaluateRegisteredDeploymentEligibilityV1(
  store: DeploymentProfileStore,
  nodeId: string,
  registeredNodes: readonly ComputeNodeConfig[],
  context: {
    connection: { online: boolean; checkedAt: string } | null | undefined;
    requester: DeploymentProfileOwner;
    nowMs?: number;
  },
): DeploymentEligibilityResult {
  const registeredNode = registeredNodes.find((node) => node.id === nodeId);
  if (!registeredNode) return { eligible: false, reasonCode: 'node_not_registered' };
  const resolution = store.resolveProfile(nodeId, registeredNodes);
  if (!resolution.profile) return { eligible: false, reasonCode: resolution.reasonCode ?? 'profile_not_found' };
  return evaluateDeploymentEligibilityV1(resolution.profile, { ...context, registeredNode });
}


/**
 * Runtime deployment gate. It checks registration, profile validity, explicit
 * authorization and owner scope before probing; only authorized targets are
 * probed, and their fresh online evidence is then evaluated fail-closed.
 */
export async function assertDeploymentTargetsEligibleV1(args: {
  store: DeploymentProfileStore;
  nodeIds: readonly string[];
  registeredNodes: readonly ComputeNodeConfig[];
  requester: DeploymentProfileOwner;
  probeNode: (nodeId: string) => Promise<{ online: boolean; checkedAt: string }>;
  nowMs?: number;
}): Promise<void> {
  for (const nodeId of args.nodeIds) {
    const node = args.registeredNodes.find((item) => item.id === nodeId);
    const resolution = args.store.resolveProfile(nodeId, args.registeredNodes);
    if (!resolution.profile) {
      throw new Error(`Deployment blocked for '${nodeId}': ${resolution.reasonCode ?? 'profile_not_found'}`);
    }
    const baseContext = { registeredNode: node, requester: args.requester, nowMs: args.nowMs };
    const authorization = evaluateDeploymentEligibilityV1(resolution.profile, {
      ...baseContext, connection: null,
    });
    if (authorization.reasonCode !== 'connection_unknown') {
      throw new Error(`Deployment blocked for '${nodeId}': ${authorization.reasonCode}`);
    }
    let connection: { online: boolean; checkedAt: string };
    try {
      connection = await args.probeNode(nodeId);
    } catch {
      throw new Error(`Deployment blocked for '${nodeId}': connection_unknown`);
    }
    const decision = evaluateDeploymentEligibilityV1(resolution.profile, {
      ...baseContext, connection,
    });
    if (!decision.eligible) {
      throw new Error(`Deployment blocked for '${nodeId}': ${decision.reasonCode ?? 'unknown'}`);
    }
  }
}
