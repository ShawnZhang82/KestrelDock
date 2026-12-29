export type PermissionProfileId = 'read_only' | 'daily_collab' | 'trusted_auto';

export const PERMISSION_PROFILE_IDS: PermissionProfileId[] = ['read_only', 'daily_collab', 'trusted_auto'];

export function parsePermissionProfileId(raw: unknown): PermissionProfileId | null {
  return typeof raw === 'string' && (PERMISSION_PROFILE_IDS as string[]).includes(raw.trim())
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

export function permissionProfileLabel(id: PermissionProfileId, zh: boolean): string {
  if (id === 'read_only') return zh ? '只读问答' : 'Read-only';
  if (id === 'trusted_auto') return zh ? '可信自动' : 'Trusted auto';
  return zh ? '日常协作' : 'Daily collaboration';
}

export function permissionProfileSummary(id: PermissionProfileId, zh: boolean): string {
  if (id === 'read_only') {
    return zh
      ? '只读代码与资料、回答问题；不允许写工作区，启动子代理前需确认。'
      : 'Read code and resources only; no workspace writes, confirmation before spawning subagents.';
  }
  if (id === 'trusted_auto') {
    return zh
      ? '常规执行与子代理委派自动放行；不含 admin 系统管理权限，高危动作仍受底层安全策略约束。'
      : 'Auto-runs routine execution and allowed subagent delegations; excludes admin tier and stays subject to policy gates.';
  }
  return zh
    ? '日常默认档：可读代码与执行受控任务，写入与合并按沙箱基线执行，子代理按安全审查自动分流。'
    : 'Default tier: read code and run controlled tasks, writes follow sandbox baseline, subagents follow review policy.';
}

export function defaultSubagentPolicyForProfile(id: PermissionProfileId): 'auto_review' | 'always_ask' | 'auto_all' {
  if (id === 'read_only') return 'always_ask';
  if (id === 'trusted_auto') return 'auto_all';
  return 'auto_review';
}
