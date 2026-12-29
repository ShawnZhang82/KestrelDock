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
  if (tier === 'admin' || tier === 'deploy' || tier === 'execute') return 'trusted_auto';
  if (tier === 'read') return 'read_only';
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
      ? '权限等级 execute：允许文件读写与命令/测试执行，子代理委派自动放行；不含 admin/deploy 系统与部署权限。'
      : 'Tier execute: file writes and shell/test execution plus automatic subagent delegation; excludes admin/deploy tiers.';
  }
  return zh
    ? '权限等级 write：允许读写工作区文件（isolated_worktree 角色保留补丁审批）；不放开 shell_exec 命令执行（execute 级）。'
    : 'Tier write: workspace file read/write (worktree roles keep patch review); does not grant shell_exec (execute tier).';
}

export function defaultSubagentPolicyForProfile(id: PermissionProfileId): 'auto_review' | 'always_ask' | 'auto_all' {
  if (id === 'read_only') return 'always_ask';
  if (id === 'trusted_auto') return 'auto_all';
  return 'auto_review';
}
