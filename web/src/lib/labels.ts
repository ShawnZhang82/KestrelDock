const STATUS_ZH: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  running: '运行中',
  queued: '排队中',
  cancelled: '已取消',
  canceled: '已取消',
  timed_out: '已超时',
  timeout: '超时',
  awaiting_approval: '待审批',
  pending: '待执行',
  preparing: '准备中',
  validating: '校验中',
  retry_wait: '等待重试',
  published: '已发布',
  draft: '草稿',
  active: '当前版本',
  archived: '已归档',
  deprecated: '已弃用',
  skipped: '已跳过',
  blocked: '已拦截',
  ok: '正常',
  normal: '正常',
  warning: '警告',
  warn: '警告',
  critical: '紧急',
  open: '未处理',
  closed: '已关闭',
  clear: '正常',
  attached: '已关联',
  managed: '托管',
  local: '本地',
  override: '已覆盖',
  complete: '已完成',
  partial: '部分完成',
  context_only: '仅上下文',
  approved: '已批准',
  rejected: '已驳回',
  idle: '空闲',
  proposed: '待确认',
  ready: '就绪',
  fresh: '新鲜',
  stale: '过期',
  loading: '加载中',
  online: '在线',
  offline: '离线',
  unavailable: '不可用',
  degraded: '降级',
  dispatched: '已派发执行中',
  preflight_skipped: '前置检查跳过',
  overlap_skipped: '重叠跳过',
  budget_blocked: '预算拦截',
  circuit_open: '熔断拦截',
};

const STATUS_EN: Record<string, string> = {
  succeeded: 'Done',
  failed: 'Failed',
  running: 'Running',
  queued: 'Queued',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  timed_out: 'Timed out',
  awaiting_approval: 'Review',
  retry_wait: 'Retry wait',
  validating: 'Validating',
  preparing: 'Preparing',
  published: 'Published',
  active: 'Active',
  skipped: 'Skipped',
  blocked: 'Blocked',
  ok: 'OK',
  normal: 'Normal',
  fresh: 'Fresh',
  stale: 'Stale',
  loading: 'Loading',
  online: 'Online',
  offline: 'Offline',
  open: 'Open',
  dispatched: 'Running',
  preflight_skipped: 'Preflight skipped',
  overlap_skipped: 'Overlap skipped',
  budget_blocked: 'Budget blocked',
  circuit_open: 'Circuit open',
  attached: 'Attached',
  managed: 'Managed',
  local: 'Local',
  override: 'Override',
};

export function statusLabel(value: string | undefined | null, zh: boolean): string {
  if (!value) return '—';
  if (zh) return STATUS_ZH[value] ?? value;
  return STATUS_EN[value] ?? value;
}

export function dataPolicyLabel(value: string | undefined | null, zh: boolean): string {
  if (!value) return '—';
  if (zh) {
    if (value === 'local_only') return '仅本地处理';
    if (value === 'cloud_allowed') return '允许云端模型';
  }
  return value === 'local_only' ? 'Local only' : value === 'cloud_allowed' ? 'Cloud allowed' : value;
}

export function statusTone(value: string | undefined | null): 'ok' | 'warn' | 'err' | 'accent' | '' {
  if (!value) return '';
  if (value === 'succeeded' || value === 'published' || value === 'ok' || value === 'approved' || value === 'ready' || value === 'normal' || value === 'fresh') return 'ok';
  if (value === 'failed' || value === 'timed_out' || value === 'err' || value === 'rejected' || value === 'error' || value === 'critical') return 'err';
  if (value === 'running' || value === 'active' || value === 'accent' || value === 'dispatched') return 'accent';
  if (value === 'stale') return 'warn';
  if (value === 'queued' || value === 'awaiting_approval' || value === 'warn' || value === 'warning' || value === 'partial' || value === 'preflight_skipped' || value === 'overlap_skipped' || value === 'budget_blocked') return 'warn';
  if (value === 'circuit_open') return 'err';
  return '';
}

const FALLBACK_REASON_ZH: Record<string, string> = {
  pi_binary_not_found: 'pi 二进制缺失',
  delegation_requires_generic_loop: '需子代理委派循环',
  mcp_pool_unavailable: '宿主机 MCP 池不可用',
  mcp_bridge_setup_failed: 'MCP 桥接初始化失败',
  mcp_bridge_runtime_failed: 'MCP 桥接扩展加载失败',
  role_uses_mcp_tools: '角色绑定了 MCP 工具',
};

export function formatExecutionFallbackLabel(
  effectiveAdapter: string | null | undefined,
  fallbackReason: string | null | undefined,
  zh: boolean,
): string | null {
  if (!fallbackReason && !effectiveAdapter) return null;
  if (!fallbackReason) return null;
  const reason = zh
    ? (FALLBACK_REASON_ZH[fallbackReason] ?? fallbackReason)
    : fallbackReason;
  const target = effectiveAdapter || 'generic_agent';
  return zh ? `pi_worker → ${target}（回退：${reason}）` : `pi_worker → ${target} (fallback: ${reason})`;
}
