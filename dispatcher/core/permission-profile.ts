import type { PermissionTier, RoleDefinition, SandboxProfile, WriteAccess } from './types.js';

export const PERMISSION_PROFILE_IDS = ['read_only', 'daily_collab', 'trusted_auto'] as const;
export type PermissionProfileId = (typeof PERMISSION_PROFILE_IDS)[number];

export interface PermissionProfileDefinition {
  id: PermissionProfileId;
  labelZh: string;
  labelEn: string;
  summaryZh: string;
  summaryEn: string;
  permissionTier: PermissionTier;
  writeAccess: WriteAccess;
  sandboxProfile: SandboxProfile;
  defaultSubagentPolicy: 'auto_review' | 'always_ask' | 'auto_all';
}

export const PERMISSION_PROFILES: Record<PermissionProfileId, PermissionProfileDefinition> = {
  read_only: {
    id: 'read_only',
    labelZh: '只读问答',
    labelEn: 'Read-only',
    summaryZh: '只读代码与资料、回答问题；不能写工作区，启动子代理前需确认。',
    summaryEn: 'Read code and resources only; no workspace writes, confirmation before spawning subagents.',
    permissionTier: 'read',
    writeAccess: 'none',
    sandboxProfile: 'readonly_local_only',
    defaultSubagentPolicy: 'always_ask',
  },
  daily_collab: {
    id: 'daily_collab',
    labelZh: '日常协作',
    labelEn: 'Daily collaboration',
    summaryZh: '日常默认档：可读代码与执行受控任务，写入/合并按既有沙箱与审批执行。',
    summaryEn: 'Default daily tier: read code and run controlled tasks, writes and merges follow sandbox review.',
    permissionTier: 'write',
    writeAccess: 'workspace_direct',
    sandboxProfile: 'workspace_test_no_net',
    defaultSubagentPolicy: 'auto_review',
  },
  trusted_auto: {
    id: 'trusted_auto',
    labelZh: '可信自动',
    labelEn: 'Trusted auto',
    summaryZh: '常规执行与子代理委派自动放行；不含 admin 系统管理权限，高危动作仍受底层策略约束。',
    summaryEn: 'Auto-runs routine execution and allowed subagent delegations; excludes admin tier and stays subject to policy gates.',
    permissionTier: 'execute',
    writeAccess: 'workspace_direct',
    sandboxProfile: 'workspace_test_no_net',
    defaultSubagentPolicy: 'auto_all',
  },
};

export function parsePermissionProfileId(raw: unknown): PermissionProfileId | null {
  return typeof raw === 'string' && (PERMISSION_PROFILE_IDS as readonly string[]).includes(raw.trim())
    ? (raw.trim() as PermissionProfileId)
    : null;
}

export function inferPermissionProfileFromLegacy(input: {
  write_access?: string | null;
  permission_tier?: string | null;
  sandbox_profile?: string | null;
}): PermissionProfileId {
  const tier = input.permission_tier ?? 'read';
  const writeAccess = input.write_access ?? 'none';
  if (tier === 'admin' || tier === 'deploy' || tier === 'execute') return 'trusted_auto';
  if (writeAccess === 'none' && tier === 'read') return 'read_only';
  return 'daily_collab';
}

export function getPermissionProfile(id: PermissionProfileId): PermissionProfileDefinition {
  return PERMISSION_PROFILES[id];
}

export function applyPermissionProfileEnvelope(
  role: RoleDefinition,
  profileId: PermissionProfileId | null | undefined,
): RoleDefinition {
  if (!profileId || !(profileId in PERMISSION_PROFILES)) return role;
  const profile = PERMISSION_PROFILES[profileId];
  let writeAccess: WriteAccess = profile.writeAccess;
  if (role.write_access === 'isolated_worktree' && writeAccess !== 'none') {
    writeAccess = 'isolated_worktree';
  }
  const sandboxProfile: SandboxProfile =
    writeAccess === 'none'
      ? 'readonly_local_only'
      : writeAccess === 'isolated_worktree'
        ? role.sandbox_profile
        : profile.sandboxProfile;
  return {
    ...role,
    permission_tier: profile.permissionTier,
    write_access: writeAccess,
    sandbox_profile: sandboxProfile,
  };
}
