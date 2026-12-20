import { z } from 'zod';
import type { ComputeNodeConfig } from './types.js';

export const DEPLOYMENT_PROFILE_SCHEMA_VERSION = 1 as const;
export const DEPLOYMENT_PROFILE_MAX_AGE_MS = 60_000;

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
  adapter: z.enum(['linux_systemd', 'macos_launchd', 'container_runtime', 'generic_agent']),
  channel: z.enum(['stable', 'beta', 'canary', 'development']),
  install: z.object({
    service_name: z.string().min(1).max(128),
    service_manager: z.enum(['systemd', 'launchd', 'container_runtime', 'agent']),
    install_root: z.string().min(1).max(512),
  }).strict(),
  secret_refs: z.array(DeploymentSecretReferenceSchema).max(16),
}).strict().superRefine((profile, context) => {
  if (new Set(profile.secret_refs.map((item) => item.purpose)).size !== profile.secret_refs.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['secret_refs'], message: 'Secret reference purposes must be unique.' });
  }
  if (profile.adapter === 'linux_systemd' && profile.platform.os !== 'linux') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adapter'], message: 'Linux systemd adapter requires a Linux node.' });
  }
  if (profile.adapter === 'macos_launchd' && profile.platform.os !== 'macos') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adapter'], message: 'macOS launchd adapter requires a macOS node.' });
  }
  const expectedServiceManager = profile.adapter === 'linux_systemd' ? 'systemd'
    : profile.adapter === 'macos_launchd' ? 'launchd'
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

export type DeploymentProfileOwner = z.infer<typeof DeploymentProfileOwnerSchema>;
export type DeploymentProfileV1 = z.infer<typeof DeploymentProfileV1Schema>;
export type DeploymentProfileFileV1 = z.infer<typeof DeploymentProfileFileV1Schema>;

export type DeploymentEligibilityReason =
  | 'profile_invalid'
  | 'node_not_registered'
  | 'node_identity_mismatch'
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
  if (!profile.deploy_enabled) return { eligible: false, reasonCode: 'deployment_not_enabled' };
  if (profile.owner.scope !== context.requester.scope) {
    return { eligible: false, reasonCode: 'owner_scope_mismatch' };
  }
  if (profile.owner.scope === 'tenant' && context.requester.scope === 'tenant'
    && profile.owner.tenant_id !== context.requester.tenant_id) {
    return { eligible: false, reasonCode: 'owner_tenant_mismatch' };
  }
  return { eligible: true };
}
