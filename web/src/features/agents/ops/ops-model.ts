import type { AgentRunSummaryItem } from '../../../lib/api';

export const RUN_STATUS_OPTIONS: string[] = [
  'queued',
  'preparing',
  'running',
  'validating',
  'retry_wait',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
];

export const DIFFICULTY_BANDS: string[] = ['low', 'medium', 'high', 'unclassified'];

const TASK_CLASS_RE = /^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/;

function toQueryString(pairs: Array<[string, string]>): string {
  if (pairs.length === 0) return '';
  return '?' + pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

type Result<T> = { ok: true } & T | { ok: false; error: string };

export function buildAgentRunsQuery(f: {
  agent_id?: string;
  agent_version?: string;
  status?: string;
  node_id?: string;
  since?: string;
  limit?: number | '';
}): Result<{ query: string }> {
  const params: Array<[string, string]> = [];
  const agentId = (f.agent_id ?? '').trim();
  const agentVersion = (f.agent_version ?? '').trim();
  const status = (f.status ?? '').trim();
  const nodeId = (f.node_id ?? '').trim();
  if (agentId) params.push(['agent_id', agentId]);
  if (agentVersion) params.push(['agent_version', agentVersion]);
  if (status) {
    if (!RUN_STATUS_OPTIONS.includes(status)) return { ok: false, error: `无效的 status 过滤条件: ${status}` };
    params.push(['status', status]);
  }
  if (nodeId) params.push(['node_id', nodeId]);
  const sinceRaw = (f.since ?? '').trim();
  if (sinceRaw) {
    const ms = Date.parse(sinceRaw);
    if (!Number.isFinite(ms)) return { ok: false, error: 'since 需为合法日期/ISO 时间' };
    params.push(['since', new Date(ms).toISOString()]);
  }
  if (f.limit !== undefined && f.limit !== '') {
    const n = Number(f.limit);
    if (!Number.isInteger(n) || n < 1 || n > 200) return { ok: false, error: 'limit 必须为 1–200 的整数' };
    params.push(['limit', String(n)]);
  }
  return { ok: true, query: toQueryString(params) };
}

export function normalizeAgentRunSummary(item: AgentRunSummaryItem): {
  runId: string;
  agentId: string;
  agentVersion: string;
  role: string;
  status: string;
  nodeId: string;
  createdAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string;
  errorText: string | null;
  childRunsCount: number;
  artifactsCount: number;
  stopReason: string | null;
  effectiveAdapter: string | null;
  fallbackReason: string | null;
} {
  let durationMs: number | null = null;
  if (item.finished_at && item.started_at) {
    const s = Date.parse(item.started_at);
    const f = Date.parse(item.finished_at);
    if (Number.isFinite(s) && Number.isFinite(f) && f >= s) durationMs = f - s;
  }
  return {
    runId: item.run_id,
    agentId: item.agent_id || '—',
    agentVersion: item.agent_version || '—',
    role: item.role || '—',
    status: item.status || '—',
    nodeId: item.node_id || '—',
    createdAt: item.created_at || '',
    finishedAt: item.finished_at ?? null,
    durationMs,
    summary: item.summary ?? '',
    errorText: item.error?.message ?? null,
    childRunsCount: item.child_runs_count ?? 0,
    artifactsCount: item.artifacts_count ?? 0,
    stopReason: item.stop_reason ?? null,
    effectiveAdapter: item.effective_adapter ?? null,
    fallbackReason: item.fallback_reason ?? null,
  };
}

export interface QualityQueryForm {
  agent_id?: string;
  days?: number | '';
  min_sample_size?: number | '';
  limit?: number | '';
  task_class?: string;
  difficulty_band?: string;
}

function checkIntRange(raw: number | '' | undefined, min: number, max: number, label: string): string | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return `${label} 必须为 ${min}–${max} 的整数`;
  return null;
}

export function buildQualityQuery(f: QualityQueryForm): Result<{ query: string }> {
  const params: Array<[string, string]> = [];
  const errDays = checkIntRange(f.days, 1, 365, 'days');
  if (errDays) return { ok: false, error: errDays };
  const errMin = checkIntRange(f.min_sample_size, 5, 100, 'min_sample_size');
  if (errMin) return { ok: false, error: errMin };
  const errLimit = checkIntRange(f.limit, 100, 5000, 'limit');
  if (errLimit) return { ok: false, error: errLimit };

  if (f.agent_id?.trim()) params.push(['agent_id', f.agent_id.trim()]);
  if (f.days !== undefined && f.days !== '') params.push(['days', String(f.days)]);
  if (f.min_sample_size !== undefined && f.min_sample_size !== '') params.push(['min_sample_size', String(f.min_sample_size)]);
  if (f.limit !== undefined && f.limit !== '') params.push(['limit', String(f.limit)]);
  const tc = (f.task_class ?? '').trim();
  if (tc) {
    if (!TASK_CLASS_RE.test(tc)) return { ok: false, error: `task_class '${tc}' 格式不合法` };
    params.push(['task_class', tc]);
  }
  const db = (f.difficulty_band ?? '').trim();
  if (db) {
    if (!DIFFICULTY_BANDS.includes(db)) return { ok: false, error: `无效的 difficulty_band: ${db}` };
    params.push(['difficulty_band', db]);
  }
  return { ok: true, query: toQueryString(params) };
}

export interface RouteSimulatorForm {
  task_class: string;
  requiredToolsText?: string;
  backend?: string;
  model_id?: string;
  min_context_tokens?: number | '';
  min_output_tokens?: number | '';
  requires_vision?: boolean;
  allow_partial?: boolean;
  verify?: boolean;
}

export function buildRouteSimulatorBody(form: RouteSimulatorForm): Result<{ body: Record<string, unknown> }> {
  const tc = form.task_class.trim();
  if (!tc || !TASK_CLASS_RE.test(tc)) {
    return { ok: false, error: 'task_class 必填，需为角色组（如 coding）或角色 ID（如 coding/reviewer），小写字母开头' };
  }
  const body: Record<string, unknown> = { task_class: tc };
  const tools = Array.from(new Set((form.requiredToolsText ?? '').split(',').map((s) => s.trim()).filter(Boolean))).slice(0, 32);
  if (tools.length > 0) body['required_tools'] = tools;
  if (form.backend?.trim()) body['backend'] = form.backend.trim();
  if (form.model_id?.trim()) body['model_id'] = form.model_id.trim();
  const errCtx = checkIntRange(form.min_context_tokens, 1, 1_000_000, 'min_context_tokens');
  if (errCtx) return { ok: false, error: errCtx };
  const errOut = checkIntRange(form.min_output_tokens, 1, 1_000_000, 'min_output_tokens');
  if (errOut) return { ok: false, error: errOut };
  if (form.min_context_tokens !== undefined && form.min_context_tokens !== '') body['min_context_tokens'] = Number(form.min_context_tokens);
  if (form.min_output_tokens !== undefined && form.min_output_tokens !== '') body['min_output_tokens'] = Number(form.min_output_tokens);
  if (form.requires_vision) body['requires_vision'] = true;
  if (form.allow_partial) body['allow_partial'] = true;
  if (form.verify) body['verify'] = true;
  return { ok: true, body };
}

export function fmtMs(v?: number | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${Math.round(v)}ms`;
}

export function fmtPct(v?: number | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}
