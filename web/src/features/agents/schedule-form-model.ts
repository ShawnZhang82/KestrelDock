import type { ScheduleSummary } from '../../lib/api';

export interface ScheduleFormValues {
  name: string;
  description: string;
  enabled: boolean;
  targetKind: 'agent' | 'workflow';
  targetId: string;
  targetVersion: string;
  taskPrompt: string;
  inputsText: string;
  triggerKind: 'cron' | 'interval' | 'event';
  cronExpr: string;
  intervalSeconds: string;
  eventType: string;
  timezone: string;
  overlapPolicy: 'skip' | 'allow' | 'cancel_previous';
  misfirePolicy: 'skip_stale' | 'run_once';
  maxDailyRuns: string;
  dailyTokenBudget: string;
  maxConsecutiveFailures: string;
  memoryNamespace: string;
  preflightTool: string;
  preflightArgsText: string;
}

export function emptyScheduleFormValues(): ScheduleFormValues {
  return {
    name: '',
    description: '',
    enabled: true,
    targetKind: 'agent',
    targetId: '',
    targetVersion: '',
    taskPrompt: '',
    inputsText: '{}',
    triggerKind: 'cron',
    cronExpr: '0 9 * * *',
    intervalSeconds: '3600',
    eventType: '',
    timezone: 'UTC',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: '',
    dailyTokenBudget: '',
    maxConsecutiveFailures: '',
    memoryNamespace: '',
    preflightTool: '',
    preflightArgsText: '{}',
  };
}

function jsonOrDefault(v: unknown): string {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v as Record<string, unknown>).length === 0) return '{}';
  return JSON.stringify(v, null, 2);
}

export function scheduleToFormValues(s: Partial<ScheduleSummary>): ScheduleFormValues {
  return {
    name: s.name ?? '',
    description: s.description ?? '',
    enabled: s.enabled ?? true,
    targetKind: s.targetKind === 'workflow' ? 'workflow' : 'agent',
    targetId: s.targetId ?? '',
    targetVersion: s.targetVersion ?? '',
    taskPrompt: s.taskPrompt ?? '',
    inputsText: jsonOrDefault(s.inputs),
    triggerKind: s.triggerKind === 'interval' ? 'interval' : s.triggerKind === 'event' ? 'event' : 'cron',
    cronExpr: s.cronExpr ?? '0 9 * * *',
    intervalSeconds: s.intervalSeconds != null ? String(s.intervalSeconds) : '3600',
    eventType: s.eventType ?? '',
    timezone: s.timezone || 'UTC',
    overlapPolicy: s.overlapPolicy === 'allow' || s.overlapPolicy === 'cancel_previous' ? s.overlapPolicy : 'skip',
    misfirePolicy: s.misfirePolicy === 'run_once' ? 'run_once' : 'skip_stale',
    maxDailyRuns: s.maxDailyRuns != null ? String(s.maxDailyRuns) : '',
    dailyTokenBudget: s.dailyTokenBudget != null ? String(s.dailyTokenBudget) : '',
    maxConsecutiveFailures: s.maxConsecutiveFailures != null ? String(s.maxConsecutiveFailures) : '',
    memoryNamespace: s.memoryNamespace ?? '',
    preflightTool: s.preflightTool ?? '',
    preflightArgsText: jsonOrDefault(s.preflightArgs),
  };
}

function parseJsonRecord(text: string, label: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

function optPosInt(text: string): number | undefined {
  const t = text.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) throw new Error('预算数值必须为正数');
  return Math.max(1, Math.round(n));
}

export function buildScheduleBody(v: ScheduleFormValues): Record<string, unknown> {
  const inputs = parseJsonRecord(v.inputsText, 'inputs');
  const preflightArgs = parseJsonRecord(v.preflightArgsText, 'preflight_args');
  let intervalNum: number | undefined;
  const intervalText = v.intervalSeconds.trim();
  const intervalRaw = Number(intervalText);
  if (v.triggerKind === 'interval') {
    if (!intervalText || !Number.isFinite(intervalRaw) || intervalRaw <= 0) {
      throw new Error('间隔触发必须填写正整数秒数');
    }
    intervalNum = Math.max(1, Math.round(intervalRaw));
  } else if (intervalText && Number.isFinite(intervalRaw) && intervalRaw > 0) {
    intervalNum = Math.max(1, Math.round(intervalRaw));
  }

  if (v.triggerKind === 'event' && !v.eventType.trim()) throw new Error('事件触发必须填写 event_type');
  if (v.triggerKind === 'cron' && !v.cronExpr.trim()) throw new Error('Cron 表达式不能为空');

  const maxDaily = optPosInt(v.maxDailyRuns);
  const dailyBudget = optPosInt(v.dailyTokenBudget);
  const maxFail = optPosInt(v.maxConsecutiveFailures);

  return {
    name: v.name.trim(),
    description: v.description.trim() || null,
    enabled: v.enabled,
    target_kind: v.targetKind,
    target_id: v.targetId.trim(),
    ...(v.targetVersion.trim() ? { target_version: v.targetVersion.trim() } : {}),
    task_prompt: v.taskPrompt.trim() || null,
    inputs,
    trigger_kind: v.triggerKind,
    ...(v.cronExpr.trim() ? { cron_expr: v.cronExpr.trim() } : {}),
    ...(intervalNum !== undefined ? { interval_seconds: intervalNum } : {}),
    event_type: v.eventType.trim() || null,
    timezone: v.timezone.trim() || 'UTC',
    overlap_policy: v.overlapPolicy,
    misfire_policy: v.misfirePolicy,
    ...(maxDaily !== undefined ? { max_daily_runs: maxDaily } : {}),
    ...(dailyBudget !== undefined ? { daily_token_budget: dailyBudget } : {}),
    ...(maxFail !== undefined ? { max_consecutive_failures: maxFail } : {}),
    memory_namespace: v.memoryNamespace.trim() || null,
    preflight_tool: v.preflightTool.trim() || null,
    preflight_args: preflightArgs,
  };
}

export function formatScheduleRunErrorSummary(r: Record<string, unknown>): string {
  const err = typeof r['error'] === 'string' ? r['error'].trim() : '';
  if (err) return err;
  const errMsg = typeof r['errorMessage'] === 'string' ? r['errorMessage'].trim() : '';
  if (errMsg) return errMsg;
  const summary = typeof r['summary'] === 'string' ? r['summary'].trim() : '';
  return summary || '';
}
