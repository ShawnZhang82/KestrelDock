export interface ScheduleRunView {
  runSeqId?: string;
  scheduleId?: string;
  triggerReason?: string;
  status: string;
  summary: string | null;
  dispatchedRunId: string | null;
  tokensUsed: number;
  startedAt?: string;
  finishedAt: string | null;
  preflightResult: Record<string, unknown> | null;
}

export interface ManualRunTrackerState {
  phase: 'running' | 'finished';
  startedAtMs: number;
  runSeqId?: string;
  run?: ScheduleRunView;
  httpSettled?: boolean;
  fetchError?: string;
  note?: string;
}

export interface ScheduleRunPresentation {
  tone: 'ok' | 'err' | 'warn' | 'accent' | '';
  isActive: boolean;
  headlineZh: string;
  headlineEn: string;
}

export function normalizeScheduleRun(raw: Record<string, unknown> | undefined | null): ScheduleRunView | null {
  if (!raw || typeof raw !== 'object') return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  return {
    runSeqId: str(raw['runSeqId']),
    scheduleId: str(raw['scheduleId']),
    triggerReason: str(raw['triggerReason']),
    status: str(raw['status']) ?? 'dispatched',
    summary: str(raw['summary']) ?? null,
    dispatchedRunId: str(raw['dispatchedRunId']) ?? null,
    tokensUsed: typeof raw['tokensUsed'] === 'number' && Number.isFinite(raw['tokensUsed']) ? raw['tokensUsed'] : 0,
    startedAt: str(raw['startedAt']),
    finishedAt: str(raw['finishedAt']) ?? null,
    preflightResult:
      raw['preflightResult'] && typeof raw['preflightResult'] === 'object' && !Array.isArray(raw['preflightResult'])
        ? (raw['preflightResult'] as Record<string, unknown>)
        : null,
  };
}

export function scheduleRunPresentation(status: string, finished: boolean): ScheduleRunPresentation {
  switch (status) {
    case 'succeeded':
      return { tone: 'ok', isActive: false, headlineZh: '任务执行成功', headlineEn: 'Schedule executed successfully' };
    case 'failed':
      return { tone: 'err', isActive: false, headlineZh: '任务执行失败', headlineEn: 'Schedule execution failed' };
    case 'preflight_skipped':
      return { tone: 'warn', isActive: false, headlineZh: '未唤醒目标：前置检查判定本次无需执行', headlineEn: 'Target not woken: preflight skipped this run' };
    case 'overlap_skipped':
      return { tone: 'warn', isActive: false, headlineZh: '未重复执行：上一次运行仍在进行中（overlap_policy=skip）', headlineEn: 'Not started: previous run still active (overlap skip)' };
    case 'budget_blocked':
      return { tone: 'warn', isActive: false, headlineZh: '未执行：已达到每日运行次数或 Token 预算上限', headlineEn: 'Blocked: daily run or token budget limit reached' };
    case 'circuit_open':
      return { tone: 'err', isActive: false, headlineZh: '未执行：熔断器处于打开状态，可先点击「重置熔断」恢复', headlineEn: 'Blocked: circuit breaker open — reset circuit first' };
    default:
      if (!finished || status === 'dispatched') {
        return { tone: 'accent', isActive: true, headlineZh: '已派发执行，正在等待目标运行完成…', headlineEn: 'Dispatched; waiting for target run to finish…' };
      }
      return { tone: '', isActive: false, headlineZh: `运行结束（状态：${status}）`, headlineEn: `Finished (${status})` };
  }
}

export function pickPolledScheduleRun(
  runs: ScheduleRunView[],
  opts: { runSeqId?: string; startedAtMs: number },
): ScheduleRunView | null {
  if (opts.runSeqId) {
    const exact = runs.find((r) => r.runSeqId === opts.runSeqId);
    if (exact) return exact;
  }
  const since = opts.startedAtMs - 5000;
  const candidates = runs.filter((r) => {
    if (r.triggerReason !== 'manual') return false;
    const t = r.startedAt ? Date.parse(r.startedAt) : Number.NaN;
    return Number.isFinite(t) && t >= since;
  });
  candidates.sort((a, b) => Date.parse(b.startedAt || '') - Date.parse(a.startedAt || ''));
  return candidates[0] ?? null;
}

export function formatScheduleRunDuration(startedAt: string | number, finishedAt?: string | number | null, nowMs = Date.now()): string {
  const startMs = typeof startedAt === 'number' ? startedAt : Date.parse(startedAt);
  const endMs = finishedAt ? (typeof finishedAt === 'number' ? finishedAt : Date.parse(finishedAt)) : nowMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '—';
  const ms = Math.max(0, endMs - startMs);
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function formatScheduleTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
