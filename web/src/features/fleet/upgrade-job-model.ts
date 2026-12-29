import type { UpgradeJobStatus } from '../../lib/api';

const JOB_STATE_ZH: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

const JOB_STATE_EN: Record<string, string> = {
  idle: 'Idle',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};

const NODE_STATE_ZH: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  restarting: '重启核验中',
  skipped: '跳过',
  succeeded: '成功',
  failed: '失败',
};

const STEP_ZH: Record<string, string> = {
  initializing: '初始化',
  preparing_release_artifact: '准备发布包',
  backing_up_hub: '备份 Hub 配置',
  updating_hub_source: '更新 Hub 源码',
  installing_hub_dependencies: '安装 Hub 依赖',
  building_hub: '构建 Hub',
  installing_hub_package: '安装 Hub 运行包',
  restarting_hub_services: '重启 Hub 服务',
  verifying_hub_health: '核验 Hub 重启后健康状态',
  rolling_back_hub: '正在回滚 Hub',
  hub_self_update_rolled_back: 'Hub 自升级已回滚',
  completed: '已完成',
  completed_with_errors: '已完成（部分节点失败）',
  cancelled: '已取消',
  timed_out: '超时终止',
  failed: '失败',
  interrupted_by_restart: '服务重启中断',
};

export function upgradeJobStateLabel(state: string | undefined, zh: boolean): string {
  const s = state ?? 'idle';
  return (zh ? JOB_STATE_ZH[s] : JOB_STATE_EN[s]) ?? s;
}

export function upgradeNodeStatusLabel(status: string | undefined, zh: boolean): string {
  const s = status ?? '';
  return zh ? (NODE_STATE_ZH[s] ?? s) : s;
}

export function upgradeStepLabel(step: string | null | undefined, zh: boolean): string {
  const s = step ?? '';
  if (!zh) return s || '—';
  if (STEP_ZH[s]) return STEP_ZH[s];
  if (s.startsWith('rollout:')) return `分批升级节点 (${s.slice('rollout:'.length)})`;
  if (s.startsWith('upgrading_node:')) return `正在升级节点 ${s.slice('upgrading_node:'.length)}`;
  return s || '—';
}

export function upgradeJobChipTone(state: string | undefined): string {
  switch (state) {
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'err';
    case 'running':
      return 'accent';
    case 'cancelled':
    case 'interrupted':
      return 'warn';
    default:
      return '';
  }
}

export function isUpgradeJobActive(
  job: { state?: string } | null | undefined,
  trackingLost: string | null | undefined,
): boolean {
  return job?.state === 'running' && !trackingLost;
}

export interface UpgradeBannerView {
  tone: 'ok' | 'err' | 'warn' | 'accent';
  title: string;
  detail: string | null;
  showLogTail: boolean;
}

export function describeUpgradeJobBanner(
  job: UpgradeJobStatus | null | undefined,
  opts: { zh: boolean; pollError?: string | null; trackingLost?: string | null },
): UpgradeBannerView | null {
  const zh = opts.zh;
  if (opts.trackingLost) {
    return {
      tone: 'warn',
      title: zh ? '任务跟踪已断开' : 'Job tracking disconnected',
      detail: `${opts.trackingLost}${zh ? '。请核对节点与 Hub 实际版本，确认无误后可重新发起升级。' : ''}`,
      showLogTail: Boolean(job?.logs?.length),
    };
  }
  if (job?.state === 'running' && opts.pollError) {
    return {
      tone: 'warn',
      title: zh ? '升级状态轮询异常（任务可能仍在运行或 Hub 正在重启）' : 'Upgrade status polling failed (job may still be running or Hub restarting)',
      detail: opts.pollError,
      showLogTail: false,
    };
  }
  if (!job) return null;

  const hubFailedMsg = job.hub_result && job.hub_result.status === 'failed' ? job.hub_result.message : null;
  switch (job.state) {
    case 'failed': {
      const detail = [job.error, hubFailedMsg].filter(Boolean).join(' · ');
      return {
        tone: 'err',
        title: zh ? '升级任务失败' : 'Upgrade failed',
        detail: detail || (zh ? '任务未成功完成，未返回具体错误信息。' : 'Job failed without an error message.'),
        showLogTail: true,
      };
    }
    case 'interrupted':
      return {
        tone: 'warn',
        title: zh ? '升级被中断（Hub 服务进程退出）' : 'Upgrade interrupted (Hub service restarted)',
        detail: job.error ?? (zh ? '服务在升级过程中重启，自动编排跟踪已中断。请核对节点与 Hub 实际版本后再决定是否重试。' : 'Service restarted during upgrade.'),
        showLogTail: true,
      };
    case 'cancelled':
      return {
        tone: 'warn',
        title: zh ? '升级任务已取消' : 'Upgrade cancelled',
        detail: zh ? '任务已在安全节点边界停止派发后续升级，已完成的节点保持当前版本。' : 'Stopped at safe checkpoint.',
        showLogTail: false,
      };
    case 'succeeded':
      return {
        tone: 'ok',
        title: zh ? '升级任务已成功完成' : 'Upgrade succeeded',
        detail: job.hub_result?.message ?? null,
        showLogTail: false,
      };
    default:
      return null;
  }
}

export function resolveUpgradePollOutcome(
  trackedJobId: string,
  res: { job?: UpgradeJobStatus | null },
): { kind: 'ok'; job: UpgradeJobStatus } | { kind: 'lost'; reason: string } {
  const job = res.job;
  if (!job) {
    return { kind: 'lost', reason: `服务端未找到任务 ${trackedJobId} 的记录（可能服务重启且历史已清理）` };
  }
  if (job.job_id && job.job_id !== trackedJobId) {
    return { kind: 'lost', reason: `任务跟踪不匹配（期望 ${trackedJobId}，返回 ${job.job_id}）` };
  }
  return { kind: 'ok', job };
}

export function nextUpgradePollDelayMs(consecutiveErrors: number): number {
  return consecutiveErrors > 0 ? 5000 : 2000;
}

export function allowedUpgradeScopes(mode: string | undefined): string[] {
  return mode === 'local_non_hub' ? ['nodes'] : ['nodes', 'hub', 'all'];
}

export function isRestartHubOptionEnabled(scope: string): boolean {
  return scope !== 'nodes';
}

export function formatUpgradeScope(scope: string | null | undefined, zh: boolean): string {
  if (!scope) return '—';
  if (!zh) return scope;
  if (scope === 'nodes') return '仅远端托管节点';
  if (scope === 'hub') return '仅 Hub 控制节点';
  if (scope === 'all') return 'Hub 与全部托管节点';
  return scope;
}

export function formatUpgradeDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): string {
  if (!startedAt || !finishedAt) return '—';
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))}s`;
  const totalSec = Math.round(ms / 1000);
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}
