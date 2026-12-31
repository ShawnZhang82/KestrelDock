import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveText } from '../secret-hygiene.js';
import { normalizeLimit } from './sqlite-helpers.js';

export type ScheduleTargetKind = 'agent' | 'workflow';
export type ScheduleTriggerKind = 'cron' | 'interval' | 'event';
export type ScheduleOverlapPolicy = 'skip' | 'cancel_previous' | 'allow';
export type ScheduleMisfirePolicy = 'skip_stale' | 'run_once';
export type ScheduleCircuitState = 'closed' | 'open';

export type ScheduleRunStatus =
  | 'preflight_skipped'
  | 'dispatched'
  | 'succeeded'
  | 'failed'
  | 'budget_blocked'
  | 'circuit_open'
  | 'overlap_skipped';

export type ScheduleTriggerReason = 'scheduled' | 'manual' | 'event';
export type AgentMemoryKind = 'cursor' | 'episodic' | 'semantic' | 'rule';
export type AgentMemoryStatus = 'active' | 'proposed';

export const MAX_AGENT_MEMORY_ENTRY_BYTES = 16 * 1024;
export const MAX_AGENT_MEMORY_ENTRIES_PER_NAMESPACE = 200;
export const MAX_SCHEDULE_RUN_HISTORY_PER_SCHEDULE = 200;

const SCHEDULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;
const MEMORY_NAMESPACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;
const MEMORY_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;

export interface AgentScheduleRecord {
  scheduleId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  targetKind: ScheduleTargetKind;
  targetId: string;
  targetVersion: string | null;
  taskPrompt: string | null;
  inputs: Record<string, unknown>;
  triggerKind: ScheduleTriggerKind;
  cronExpr: string | null;
  intervalSeconds: number | null;
  eventType: string | null;
  timezone: string;
  preflightTool: string | null;
  preflightArgs: Record<string, unknown>;
  memoryNamespace: string;
  overlapPolicy: ScheduleOverlapPolicy;
  misfirePolicy: ScheduleMisfirePolicy;
  maxDailyRuns: number;
  dailyTokenBudget: number | null;
  maxConsecutiveFailures: number;
  consecutiveFailures: number;
  circuitState: ScheduleCircuitState;
  circuitOpenedAt: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunId: string | null;
  lastStatus: string | null;
  lastPreflightSkippedAt: string | null;
  tenantId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentScheduleRunRecord {
  runSeqId: string;
  scheduleId: string;
  triggerReason: ScheduleTriggerReason;
  status: ScheduleRunStatus;
  preflightResult: Record<string, unknown> | null;
  dispatchedRunId: string | null;
  tokensUsed: number;
  summary: string | null;
  tenantId: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AgentScheduleStats {
  totalRuns7d: number;
  preflightSkipped7d: number;
  succeeded7d: number;
  failed7d: number;
  tokensUsed7d: number;
  preflightSkipRate: number;
}

export interface AgentMemoryEntryRecord {
  namespace: string;
  entryKey: string;
  kind: AgentMemoryKind;
  status: AgentMemoryStatus;
  value: unknown;
  summary: string | null;
  tenantId: string | null;
  updatedAt: string;
  expiresAt: string | null;
}

export interface AgentMemorySearchHit {
  entry: AgentMemoryEntryRecord;
  score: number;
  matchSource: 'fts5' | 'lexical';
}

export interface CreateScheduleRowInput {
  scheduleId?: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  targetKind: ScheduleTargetKind;
  targetId: string;
  targetVersion?: string | null;
  taskPrompt?: string | null;
  inputs?: Record<string, unknown>;
  triggerKind: ScheduleTriggerKind;
  cronExpr?: string | null;
  intervalSeconds?: number | null;
  eventType?: string | null;
  timezone?: string;
  preflightTool?: string | null;
  preflightArgs?: Record<string, unknown>;
  memoryNamespace?: string | null;
  overlapPolicy?: ScheduleOverlapPolicy;
  misfirePolicy?: ScheduleMisfirePolicy;
  maxDailyRuns?: number;
  dailyTokenBudget?: number | null;
  maxConsecutiveFailures?: number;
  nextRunAt?: string | null;
  tenantId?: string | null;
}

export interface UpdateScheduleRowPatch {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  targetKind?: ScheduleTargetKind;
  targetId?: string;
  targetVersion?: string | null;
  taskPrompt?: string | null;
  inputs?: Record<string, unknown>;
  triggerKind?: ScheduleTriggerKind;
  cronExpr?: string | null;
  intervalSeconds?: number | null;
  eventType?: string | null;
  timezone?: string;
  preflightTool?: string | null;
  preflightArgs?: Record<string, unknown>;
  memoryNamespace?: string;
  overlapPolicy?: ScheduleOverlapPolicy;
  misfirePolicy?: ScheduleMisfirePolicy;
  maxDailyRuns?: number;
  dailyTokenBudget?: number | null;
  maxConsecutiveFailures?: number;
  consecutiveFailures?: number;
  circuitState?: ScheduleCircuitState;
  circuitOpenedAt?: string | null;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastRunId?: string | null;
  lastStatus?: string | null;
  lastPreflightSkippedAt?: string | null;
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function safeParseJsonUnknown(raw: unknown): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function redactRecursive(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactRecursive(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactRecursive(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function assertValidMemoryNamespace(namespace: string): string {
  const ns = String(namespace ?? '').trim();
  if (!MEMORY_NAMESPACE_RE.test(ns)) {
    throw new Error(
      `Invalid agent memory namespace '${ns}': must match ${MEMORY_NAMESPACE_RE.source}`,
    );
  }
  return ns;
}

export function assertValidMemoryKey(key: string): string {
  const k = String(key ?? '').trim();
  if (!MEMORY_KEY_RE.test(k)) {
    throw new Error(`Invalid agent memory key '${k}': must match ${MEMORY_KEY_RE.source}`);
  }
  return k;
}

export class ScheduleRepository {
  private readonly db: DatabaseSync;
  private memoryFtsBackfilled = false;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private ensureMemoryFtsBackfilled(): void {
    if (this.memoryFtsBackfilled) return;
    this.memoryFtsBackfilled = true;
    try {
      const missing = this.db
        .prepare(
          `SELECT e.tenant_scope, e.namespace, e.entry_key, e.kind, e.status, e.summary, e.value_json
           FROM agent_memory_entries AS e
           WHERE NOT EXISTS (
             SELECT 1 FROM agent_memory_fts AS f
             WHERE f.tenant_scope = e.tenant_scope
               AND f.namespace = e.namespace
               AND f.entry_key = e.entry_key
           )
           LIMIT 5000`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of missing) {
        const tenantScope = String(row['tenant_scope'] ?? '');
        const namespace = String(row['namespace'] ?? '');
        const entryKey = String(row['entry_key'] ?? '');
        const kind = String(row['kind'] ?? 'episodic');
        const status = String(row['status'] ?? 'active');
        const summary = typeof row['summary'] === 'string' ? row['summary'] : null;
        const valueJson = String(row['value_json'] ?? 'null');
        const searchableText = this.buildMemorySearchableText(entryKey, summary, valueJson);
        this.db
          .prepare(
            `INSERT INTO agent_memory_fts (tenant_scope, namespace, entry_key, kind, status, searchable_text)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(tenantScope, namespace, entryKey, kind, status, searchableText);
      }
    } catch {
      // FTS5 optional fallback
    }
  }

  private mapScheduleRow(row: Record<string, unknown>): AgentScheduleRecord {
    const targetKind = row['target_kind'] === 'workflow' ? 'workflow' : 'agent';
    const triggerKind: ScheduleTriggerKind =
      row['trigger_kind'] === 'interval'
        ? 'interval'
        : row['trigger_kind'] === 'event'
          ? 'event'
          : 'cron';
    const overlapPolicy: ScheduleOverlapPolicy =
      row['overlap_policy'] === 'cancel_previous'
        ? 'cancel_previous'
        : row['overlap_policy'] === 'allow'
          ? 'allow'
          : 'skip';
    const misfirePolicy: ScheduleMisfirePolicy =
      row['misfire_policy'] === 'run_once' ? 'run_once' : 'skip_stale';
    const circuitState: ScheduleCircuitState =
      row['circuit_state'] === 'open' ? 'open' : 'closed';

    return {
      scheduleId: String(row['schedule_id']),
      name: String(row['name']),
      description:
        typeof row['description'] === 'string' && row['description'] ? row['description'] : null,
      enabled: Number(row['enabled'] ?? 0) === 1,
      targetKind,
      targetId: String(row['target_id']),
      targetVersion:
        typeof row['target_version'] === 'string' && row['target_version']
          ? row['target_version']
          : null,
      taskPrompt:
        typeof row['task_prompt'] === 'string' && row['task_prompt'] ? row['task_prompt'] : null,
      inputs: safeParseJsonObject(row['inputs_json']),
      triggerKind,
      cronExpr: typeof row['cron_expr'] === 'string' && row['cron_expr'] ? row['cron_expr'] : null,
      intervalSeconds:
        typeof row['interval_seconds'] === 'number' && Number.isFinite(row['interval_seconds'])
          ? Number(row['interval_seconds'])
          : null,
      eventType:
        typeof row['event_type'] === 'string' && row['event_type'] ? row['event_type'] : null,
      timezone: typeof row['timezone'] === 'string' && row['timezone'] ? row['timezone'] : 'UTC',
      preflightTool:
        typeof row['preflight_tool'] === 'string' && row['preflight_tool']
          ? row['preflight_tool']
          : null,
      preflightArgs: safeParseJsonObject(row['preflight_args_json']),
      memoryNamespace: String(row['memory_namespace'] ?? `schedule:${String(row['schedule_id'])}`),
      overlapPolicy,
      misfirePolicy,
      maxDailyRuns: Math.max(1, Number(row['max_daily_runs'] ?? 24)),
      dailyTokenBudget:
        typeof row['daily_token_budget'] === 'number' && Number.isFinite(row['daily_token_budget'])
          ? Number(row['daily_token_budget'])
          : null,
      maxConsecutiveFailures: Math.max(1, Number(row['max_consecutive_failures'] ?? 3)),
      consecutiveFailures: Math.max(0, Number(row['consecutive_failures'] ?? 0)),
      circuitState,
      circuitOpenedAt:
        typeof row['circuit_opened_at'] === 'string' && row['circuit_opened_at']
          ? row['circuit_opened_at']
          : null,
      lastRunAt:
        typeof row['last_run_at'] === 'string' && row['last_run_at'] ? row['last_run_at'] : null,
      nextRunAt:
        typeof row['next_run_at'] === 'string' && row['next_run_at'] ? row['next_run_at'] : null,
      lastRunId:
        typeof row['last_run_id'] === 'string' && row['last_run_id'] ? row['last_run_id'] : null,
      lastStatus:
        typeof row['last_status'] === 'string' && row['last_status'] ? row['last_status'] : null,
      lastPreflightSkippedAt:
        typeof row['last_preflight_skipped_at'] === 'string' && row['last_preflight_skipped_at']
          ? row['last_preflight_skipped_at']
          : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  private mapScheduleRunRow(row: Record<string, unknown>): AgentScheduleRunRecord {
    const preflightRaw = row['preflight_result_json'];
    return {
      runSeqId: String(row['run_seq_id']),
      scheduleId: String(row['schedule_id']),
      triggerReason:
        row['trigger_reason'] === 'manual'
          ? 'manual'
          : row['trigger_reason'] === 'event'
            ? 'event'
            : 'scheduled',
      status: String(row['status']) as ScheduleRunStatus,
      preflightResult:
        typeof preflightRaw === 'string' && preflightRaw.trim()
          ? safeParseJsonObject(preflightRaw)
          : null,
      dispatchedRunId:
        typeof row['dispatched_run_id'] === 'string' && row['dispatched_run_id']
          ? row['dispatched_run_id']
          : null,
      tokensUsed: Math.max(0, Number(row['tokens_used'] ?? 0)),
      summary: typeof row['summary'] === 'string' && row['summary'] ? row['summary'] : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      startedAt: String(row['started_at']),
      finishedAt:
        typeof row['finished_at'] === 'string' && row['finished_at'] ? row['finished_at'] : null,
    };
  }

  private mapMemoryRow(row: Record<string, unknown>): AgentMemoryEntryRecord {
    const kind: AgentMemoryKind =
      row['kind'] === 'cursor'
        ? 'cursor'
        : row['kind'] === 'semantic'
          ? 'semantic'
          : row['kind'] === 'rule'
            ? 'rule'
            : 'episodic';
    const status: AgentMemoryStatus = row['status'] === 'proposed' ? 'proposed' : 'active';
    return {
      namespace: String(row['namespace']),
      entryKey: String(row['entry_key']),
      kind,
      status,
      value: safeParseJsonUnknown(row['value_json']),
      summary: typeof row['summary'] === 'string' && row['summary'] ? row['summary'] : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      updatedAt: String(row['updated_at']),
      expiresAt:
        typeof row['expires_at'] === 'string' && row['expires_at'] ? row['expires_at'] : null,
    };
  }

  private buildMemorySearchableText(entryKey: string, summary: string | null, valueJson: string): string {
    const raw = [entryKey, summary ?? '', valueJson].join(' ');
    const base = raw
      .replace(/[{}"[\],:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000);
    // Append CJK character bigrams so SQLite FTS5 unicode61 tokenizer matches Chinese phrases cleanly
    const cjkBigrams: string[] = [];
    for (const run of base.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const seg = run[0]!;
      for (let i = 0; i < seg.length - 1 && cjkBigrams.length < 400; i += 1) {
        cjkBigrams.push(seg.slice(i, i + 2));
      }
    }
    return cjkBigrams.length > 0 ? `${base} ${cjkBigrams.join(' ')}` : base;
  }

  private syncMemoryFtsRow(params: {
    tenantScope: string;
    namespace: string;
    entryKey: string;
    kind: AgentMemoryKind;
    status: AgentMemoryStatus;
    summary: string | null;
    valueJson: string;
  }): void {
    try {
      this.db
        .prepare('DELETE FROM agent_memory_fts WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?')
        .run(params.tenantScope, params.namespace, params.entryKey);
      const searchableText = this.buildMemorySearchableText(params.entryKey, params.summary, params.valueJson);
      this.db
        .prepare(
          `INSERT INTO agent_memory_fts (tenant_scope, namespace, entry_key, kind, status, searchable_text)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(params.tenantScope, params.namespace, params.entryKey, params.kind, params.status, searchableText);
    } catch {
      // FTS5 optional fallback
    }
  }

  private deleteMemoryFtsRow(namespace: string, entryKey: string, tenantScope?: string): void {
    try {
      if (tenantScope !== undefined) {
        this.db
          .prepare('DELETE FROM agent_memory_fts WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?')
          .run(tenantScope, namespace, entryKey);
      } else {
        this.db
          .prepare('DELETE FROM agent_memory_fts WHERE namespace = ? AND entry_key = ?')
          .run(namespace, entryKey);
      }
    } catch { /* ignore */ }
  }

  private clearMemoryFtsNamespace(namespace: string, tenantScope?: string): void {
    try {
      if (tenantScope !== undefined) {
        this.db
          .prepare('DELETE FROM agent_memory_fts WHERE tenant_scope = ? AND namespace = ?')
          .run(tenantScope, namespace);
      } else {
        this.db
          .prepare('DELETE FROM agent_memory_fts WHERE namespace = ?')
          .run(namespace);
      }
    } catch { /* ignore */ }
  }

  // ---- Schedules CRUD ----

  public createSchedule(input: CreateScheduleRowInput): AgentScheduleRecord {
    const name = redactSensitiveText(String(input.name ?? '').trim()).slice(0, 140);
    if (!name) throw new Error('Schedule name is required');
    const scheduleId =
      input.scheduleId && SCHEDULE_ID_RE.test(input.scheduleId.trim())
        ? input.scheduleId.trim()
        : `sch_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const memoryNamespace = assertValidMemoryNamespace(
      input.memoryNamespace?.trim() || `schedule:${scheduleId}`,
    );

    this.db
      .prepare(
        `INSERT INTO agent_schedules (
          schedule_id, name, description, enabled, target_kind, target_id, target_version,
          task_prompt, inputs_json, trigger_kind, cron_expr, interval_seconds, event_type,
          timezone, preflight_tool, preflight_args_json, memory_namespace,
          overlap_policy, misfire_policy, max_daily_runs, daily_token_budget,
          max_consecutive_failures, consecutive_failures, circuit_state, circuit_opened_at,
          last_run_at, next_run_at, last_run_id, last_status, last_preflight_skipped_at,
          tenant_id, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, 0, 'closed', NULL,
          NULL, ?, NULL, NULL, NULL,
          ?, ?, ?
        )`,
      )
      .run(
        scheduleId,
        name,
        input.description ? redactSensitiveText(input.description.trim()).slice(0, 1000) : null,
        input.enabled === false ? 0 : 1,
        input.targetKind,
        input.targetId.trim(),
        input.targetVersion?.trim() || null,
        input.taskPrompt ? input.taskPrompt.slice(0, 8000) : null,
        JSON.stringify(input.inputs ?? {}),
        input.triggerKind,
        input.cronExpr?.trim() || null,
        input.intervalSeconds ?? null,
        input.eventType?.trim() || null,
        input.timezone?.trim() || 'UTC',
        input.preflightTool?.trim() || null,
        JSON.stringify(input.preflightArgs ?? {}),
        memoryNamespace,
        input.overlapPolicy ?? 'skip',
        input.misfirePolicy ?? 'skip_stale',
        Math.max(1, Math.min(1000, Math.round(input.maxDailyRuns ?? 24))),
        input.dailyTokenBudget != null && Number.isFinite(input.dailyTokenBudget)
          ? Math.max(100, Math.round(input.dailyTokenBudget))
          : null,
        Math.max(1, Math.min(20, Math.round(input.maxConsecutiveFailures ?? 3))),
        input.nextRunAt ?? null,
        input.tenantId?.trim() || null,
        now,
        now,
      );

    return this.getSchedule(scheduleId, input.tenantId ?? undefined)!;
  }

  public getSchedule(scheduleId: string, tenantId?: string): AgentScheduleRecord | null {
    const row =
      tenantId !== undefined
        ? (this.db
            .prepare('SELECT * FROM agent_schedules WHERE schedule_id = ? AND tenant_id = ?')
            .get(scheduleId, tenantId) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM agent_schedules WHERE schedule_id = ?')
            .get(scheduleId) as Record<string, unknown> | undefined);
    return row ? this.mapScheduleRow(row) : null;
  }

  public listSchedules(
    filter: {
      tenantId?: string | null;
      enabled?: boolean;
      targetKind?: ScheduleTargetKind;
      triggerKind?: ScheduleTriggerKind;
      eventType?: string;
      limit?: number;
    } = {},
  ): AgentScheduleRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.tenantId === null) {
      conditions.push('tenant_id IS NULL');
    } else if (filter.tenantId !== undefined) {
      conditions.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.enabled !== undefined) {
      conditions.push('enabled = ?');
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter.targetKind) {
      conditions.push('target_kind = ?');
      params.push(filter.targetKind);
    }
    if (filter.triggerKind) {
      conditions.push('trigger_kind = ?');
      params.push(filter.triggerKind);
    }
    if (filter.eventType) {
      conditions.push('event_type = ?');
      params.push(filter.eventType);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = normalizeLimit(filter.limit, 200, 500);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM agent_schedules ${where} ORDER BY updated_at DESC, schedule_id ASC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapScheduleRow(row));
  }

  public listDueSchedules(nowIso: string, limit = 50): AgentScheduleRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_schedules
         WHERE enabled = 1
           AND circuit_state = 'closed'
           AND trigger_kind IN ('cron', 'interval')
           AND next_run_at IS NOT NULL
           AND next_run_at <= ?
         ORDER BY next_run_at ASC
         LIMIT ?`,
      )
      .all(nowIso, normalizeLimit(limit, 50, 200)) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapScheduleRow(row));
  }

  public updateSchedule(
    scheduleId: string,
    patch: UpdateScheduleRowPatch,
    tenantId?: string,
  ): AgentScheduleRecord | null {
    const existing = this.getSchedule(scheduleId, tenantId);
    if (!existing) return null;

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const push = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };

    if (patch.name !== undefined) {
      const clean = redactSensitiveText(patch.name.trim()).slice(0, 140);
      if (!clean) throw new Error('Schedule name must be non-empty');
      push('name', clean);
    }
    if (patch.description !== undefined) {
      push(
        'description',
        patch.description ? redactSensitiveText(patch.description.trim()).slice(0, 1000) : null,
      );
    }
    if (patch.enabled !== undefined) push('enabled', patch.enabled ? 1 : 0);
    if (patch.targetKind !== undefined) push('target_kind', patch.targetKind);
    if (patch.targetId !== undefined) push('target_id', patch.targetId.trim());
    if (patch.targetVersion !== undefined) push('target_version', patch.targetVersion?.trim() || null);
    if (patch.taskPrompt !== undefined) push('task_prompt', patch.taskPrompt ? patch.taskPrompt.slice(0, 8000) : null);
    if (patch.inputs !== undefined) push('inputs_json', JSON.stringify(patch.inputs ?? {}));
    if (patch.triggerKind !== undefined) push('trigger_kind', patch.triggerKind);
    if (patch.cronExpr !== undefined) push('cron_expr', patch.cronExpr?.trim() || null);
    if (patch.intervalSeconds !== undefined) push('interval_seconds', patch.intervalSeconds ?? null);
    if (patch.eventType !== undefined) push('event_type', patch.eventType?.trim() || null);
    if (patch.timezone !== undefined) push('timezone', patch.timezone.trim() || 'UTC');
    if (patch.preflightTool !== undefined) push('preflight_tool', patch.preflightTool?.trim() || null);
    if (patch.preflightArgs !== undefined) push('preflight_args_json', JSON.stringify(patch.preflightArgs ?? {}));
    if (patch.memoryNamespace !== undefined) {
      push('memory_namespace', assertValidMemoryNamespace(patch.memoryNamespace));
    }
    if (patch.overlapPolicy !== undefined) push('overlap_policy', patch.overlapPolicy);
    if (patch.misfirePolicy !== undefined) push('misfire_policy', patch.misfirePolicy);
    if (patch.maxDailyRuns !== undefined) {
      push('max_daily_runs', Math.max(1, Math.min(1000, Math.round(patch.maxDailyRuns))));
    }
    if (patch.dailyTokenBudget !== undefined) {
      push(
        'daily_token_budget',
        patch.dailyTokenBudget != null && Number.isFinite(patch.dailyTokenBudget)
          ? Math.max(100, Math.round(patch.dailyTokenBudget))
          : null,
      );
    }
    if (patch.maxConsecutiveFailures !== undefined) {
      push('max_consecutive_failures', Math.max(1, Math.min(20, Math.round(patch.maxConsecutiveFailures))));
    }
    if (patch.consecutiveFailures !== undefined) {
      push('consecutive_failures', Math.max(0, Math.round(patch.consecutiveFailures)));
    }
    if (patch.circuitState !== undefined) push('circuit_state', patch.circuitState);
    if (patch.circuitOpenedAt !== undefined) push('circuit_opened_at', patch.circuitOpenedAt);
    if (patch.lastRunAt !== undefined) push('last_run_at', patch.lastRunAt);
    if (patch.nextRunAt !== undefined) push('next_run_at', patch.nextRunAt);
    if (patch.lastRunId !== undefined) push('last_run_id', patch.lastRunId);
    if (patch.lastStatus !== undefined) push('last_status', patch.lastStatus);
    if (patch.lastPreflightSkippedAt !== undefined) {
      push('last_preflight_skipped_at', patch.lastPreflightSkippedAt);
    }

    if (sets.length === 0) return existing;

    push('updated_at', new Date().toISOString());
    params.push(scheduleId);
    const whereTenant = tenantId !== undefined ? ' AND tenant_id = ?' : '';
    if (tenantId !== undefined) params.push(tenantId);

    this.db
      .prepare(`UPDATE agent_schedules SET ${sets.join(', ')} WHERE schedule_id = ?${whereTenant}`)
      .run(...params);

    return this.getSchedule(scheduleId, tenantId);
  }

  public deleteSchedule(scheduleId: string, tenantId?: string): boolean {
    const existing = this.getSchedule(scheduleId, tenantId);
    if (!existing) return false;
    if (tenantId !== undefined) {
      this.db
        .prepare('DELETE FROM agent_schedule_runs WHERE schedule_id = ? AND tenant_id = ?')
        .run(scheduleId, tenantId);
      const res = this.db
        .prepare('DELETE FROM agent_schedules WHERE schedule_id = ? AND tenant_id = ?')
        .run(scheduleId, tenantId);
      return Number(res.changes ?? 0) > 0;
    }
    this.db.prepare('DELETE FROM agent_schedule_runs WHERE schedule_id = ?').run(scheduleId);
    const res = this.db
      .prepare('DELETE FROM agent_schedules WHERE schedule_id = ?')
      .run(scheduleId);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Schedule Runs ----

  public recordScheduleRun(input: {
    runSeqId?: string;
    scheduleId: string;
    triggerReason: ScheduleTriggerReason;
    status: ScheduleRunStatus;
    preflightResult?: Record<string, unknown> | null;
    dispatchedRunId?: string | null;
    tokensUsed?: number;
    summary?: string | null;
    tenantId?: string | null;
    startedAt?: string;
    finishedAt?: string | null;
  }): AgentScheduleRunRecord {
    const runSeqId =
      input.runSeqId ?? `srun_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const startedAt = input.startedAt ?? new Date().toISOString();
    const safeSummary = input.summary ? redactSensitiveText(input.summary).slice(0, 2000) : null;
    const safePreflight = input.preflightResult
      ? JSON.stringify(redactRecursive(input.preflightResult)).slice(0, 8192)
      : null;

    this.db
      .prepare(
        `INSERT INTO agent_schedule_runs (
          run_seq_id, schedule_id, trigger_reason, status, preflight_result_json,
          dispatched_run_id, tokens_used, summary, tenant_id, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runSeqId,
        input.scheduleId,
        input.triggerReason,
        input.status,
        safePreflight,
        input.dispatchedRunId ?? null,
        Math.max(0, Math.round(input.tokensUsed ?? 0)),
        safeSummary,
        input.tenantId ?? null,
        startedAt,
        input.finishedAt ?? null,
      );

    // Keep run history bounded per schedule.
    this.db
      .prepare(
        `DELETE FROM agent_schedule_runs
         WHERE schedule_id = ?
           AND id NOT IN (
             SELECT id FROM agent_schedule_runs
             WHERE schedule_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
      )
      .run(input.scheduleId, input.scheduleId, MAX_SCHEDULE_RUN_HISTORY_PER_SCHEDULE);

    const row = this.db
      .prepare('SELECT * FROM agent_schedule_runs WHERE run_seq_id = ?')
      .get(runSeqId) as Record<string, unknown>;
    return this.mapScheduleRunRow(row);
  }

  public updateScheduleRun(
    runSeqId: string,
    patch: {
      status?: ScheduleRunStatus;
      dispatchedRunId?: string | null;
      tokensUsed?: number;
      summary?: string | null;
      finishedAt?: string | null;
    },
  ): AgentScheduleRunRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.dispatchedRunId !== undefined) {
      sets.push('dispatched_run_id = ?');
      params.push(patch.dispatchedRunId);
    }
    if (patch.tokensUsed !== undefined) {
      sets.push('tokens_used = ?');
      params.push(Math.max(0, Math.round(patch.tokensUsed)));
    }
    if (patch.summary !== undefined) {
      sets.push('summary = ?');
      params.push(patch.summary ? redactSensitiveText(patch.summary).slice(0, 2000) : null);
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      params.push(patch.finishedAt);
    }
    if (sets.length === 0) return null;
    params.push(runSeqId);
    this.db
      .prepare(`UPDATE agent_schedule_runs SET ${sets.join(', ')} WHERE run_seq_id = ?`)
      .run(...params);
    const row = this.db
      .prepare('SELECT * FROM agent_schedule_runs WHERE run_seq_id = ?')
      .get(runSeqId) as Record<string, unknown> | undefined;
    return row ? this.mapScheduleRunRow(row) : null;
  }

  public listScheduleRuns(
    scheduleId: string,
    options: { tenantId?: string; limit?: number } = {},
  ): AgentScheduleRunRecord[] {
    const limit = normalizeLimit(options.limit, 50, 200);
    const rows =
      options.tenantId !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM agent_schedule_runs
               WHERE schedule_id = ? AND tenant_id = ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(scheduleId, options.tenantId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM agent_schedule_runs
               WHERE schedule_id = ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(scheduleId, limit) as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapScheduleRunRow(row));
  }

  public countDailyScheduleWakes(scheduleId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM agent_schedule_runs
         WHERE schedule_id = ?
           AND started_at >= ?
           AND status IN ('dispatched', 'succeeded', 'failed')`,
      )
      .get(scheduleId, sinceIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public sumDailyScheduleTokens(scheduleId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(tokens_used), 0) AS total FROM agent_schedule_runs
         WHERE schedule_id = ?
           AND started_at >= ?`,
      )
      .get(scheduleId, sinceIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  public getScheduleStats(scheduleId: string, nowMs = Date.now()): AgentScheduleStats {
    const sinceIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'preflight_skipped' THEN 1 ELSE 0 END) AS skipped,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           COALESCE(SUM(tokens_used), 0) AS tokens
         FROM agent_schedule_runs
         WHERE schedule_id = ? AND started_at >= ?`,
      )
      .get(scheduleId, sinceIso) as Record<string, unknown> | undefined;
    const total = Number(row?.['total'] ?? 0);
    const skipped = Number(row?.['skipped'] ?? 0);
    return {
      totalRuns7d: total,
      preflightSkipped7d: skipped,
      succeeded7d: Number(row?.['succeeded'] ?? 0),
      failed7d: Number(row?.['failed'] ?? 0),
      tokensUsed7d: Number(row?.['tokens'] ?? 0),
      preflightSkipRate: total > 0 ? Math.round((skipped / total) * 1000) / 1000 : 0,
    };
  }

  // ---- Persistent Agent Memory & Cursors ----

  public putAgentMemoryEntry(input: {
    namespace: string;
    entryKey: string;
    kind?: AgentMemoryKind;
    status?: AgentMemoryStatus;
    value: unknown;
    summary?: string | null;
    tenantId?: string | null;
    expiresAt?: string | null;
  }): AgentMemoryEntryRecord {
    const namespace = assertValidMemoryNamespace(input.namespace);
    const entryKey = assertValidMemoryKey(input.entryKey);
    const kind: AgentMemoryKind = input.kind ?? 'episodic';
    const status: AgentMemoryStatus = input.status === 'proposed' ? 'proposed' : 'active';
    const sanitized = redactRecursive(input.value);
    const valueJson = JSON.stringify(sanitized ?? null);
    if (Buffer.byteLength(valueJson, 'utf8') > MAX_AGENT_MEMORY_ENTRY_BYTES) {
      throw new Error(
        `Agent memory entry '${namespace}/${entryKey}' exceeds max size (${MAX_AGENT_MEMORY_ENTRY_BYTES} bytes)`,
      );
    }
    const summary = input.summary ? redactSensitiveText(input.summary).slice(0, 500) : null;
    const now = new Date().toISOString();
    const tenantIdVal = input.tenantId?.trim() || null;
    const tenantScope = tenantIdVal ?? '';

    this.pruneExpiredAgentMemory(now);

    // Check tenant-scoped namespace entry count cap for new keys.
    const existing = this.db
      .prepare('SELECT 1 FROM agent_memory_entries WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?')
      .get(tenantScope, namespace, entryKey);
    if (!existing) {
      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM agent_memory_entries WHERE tenant_scope = ? AND namespace = ?')
        .get(tenantScope, namespace) as { cnt?: number } | undefined;
      const count = Number(countRow?.cnt ?? 0);
      if (count >= MAX_AGENT_MEMORY_ENTRIES_PER_NAMESPACE) {
        // Evict oldest episodic entries strictly within the caller's tenant_scope (and sync FTS5).
        const evictRows = this.db
          .prepare(
            `SELECT entry_key FROM agent_memory_entries
             WHERE tenant_scope = ? AND namespace = ? AND kind = 'episodic'
             ORDER BY updated_at ASC
             LIMIT ?`,
          )
          .all(tenantScope, namespace, count - MAX_AGENT_MEMORY_ENTRIES_PER_NAMESPACE + 1) as Array<{ entry_key: string }>;
        if (evictRows.length === 0) {
          throw new Error(
            `Agent memory namespace '${namespace}' reached cap (${MAX_AGENT_MEMORY_ENTRIES_PER_NAMESPACE} entries)`,
          );
        }
        const delEntry = this.db.prepare(
          'DELETE FROM agent_memory_entries WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?',
        );
        for (const r of evictRows) {
          delEntry.run(tenantScope, namespace, r.entry_key);
          this.deleteMemoryFtsRow(namespace, r.entry_key, tenantScope);
        }
      }
    }

    this.db
      .prepare(
        `INSERT INTO agent_memory_entries (
          tenant_scope, namespace, entry_key, kind, status, value_json, summary, tenant_id, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_scope, namespace, entry_key) DO UPDATE SET
          kind = excluded.kind,
          status = excluded.status,
          value_json = excluded.value_json,
          summary = excluded.summary,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at`,
      )
      .run(
        tenantScope,
        namespace,
        entryKey,
        kind,
        status,
        valueJson,
        summary,
        tenantIdVal,
        now,
        input.expiresAt ?? null,
      );

    this.syncMemoryFtsRow({
      tenantScope,
      namespace,
      entryKey,
      kind,
      status,
      summary,
      valueJson,
    });

    const savedRow = this.db
      .prepare(
        `SELECT * FROM agent_memory_entries
         WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?`,
      )
      .get(tenantScope, namespace, entryKey) as Record<string, unknown> | undefined;
    return savedRow ? this.mapMemoryRow(savedRow) : this.getAgentMemoryEntry(namespace, entryKey, tenantIdVal ?? undefined)!;
  }

  public getAgentMemoryEntry(
    namespace: string,
    entryKey: string,
    tenantId?: string,
  ): AgentMemoryEntryRecord | null {
    const now = new Date().toISOString();
    const row =
      tenantId !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM agent_memory_entries
               WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?
                 AND (expires_at IS NULL OR expires_at > ?)`,
            )
            .get(tenantId, namespace, entryKey, now) as Record<string, unknown> | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM agent_memory_entries
               WHERE namespace = ? AND entry_key = ?
                 AND (expires_at IS NULL OR expires_at > ?)
               ORDER BY (tenant_scope = '') DESC, updated_at DESC
               LIMIT 1`,
            )
            .get(namespace, entryKey, now) as Record<string, unknown> | undefined);
    return row ? this.mapMemoryRow(row) : null;
  }

  public listAgentMemoryEntries(
    namespace: string,
    options: { kind?: AgentMemoryKind; tenantId?: string; limit?: number } = {},
  ): AgentMemoryEntryRecord[] {
    const now = new Date().toISOString();
    const conditions = ['namespace = ?', '(expires_at IS NULL OR expires_at > ?)'];
    const params: Array<string | number> = [namespace, now];
    if (options.kind) {
      conditions.push('kind = ?');
      params.push(options.kind);
    }
    if (options.tenantId !== undefined) {
      conditions.push('tenant_scope = ?');
      params.push(options.tenantId);
    }
    const limit = normalizeLimit(options.limit, 100, 200);
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_memory_entries
         WHERE ${conditions.join(' AND ')}
         ORDER BY updated_at DESC, entry_key ASC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapMemoryRow(row));
  }

  public listAgentMemoryNamespaces(tenantId?: string): Array<{
    namespace: string;
    entryCount: number;
    lastUpdatedAt: string;
  }> {
    const now = new Date().toISOString();
    const rows =
      tenantId !== undefined
        ? (this.db
            .prepare(
              `SELECT namespace, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
               FROM agent_memory_entries
               WHERE tenant_id = ? AND (expires_at IS NULL OR expires_at > ?)
               GROUP BY namespace
               ORDER BY last_updated DESC`,
            )
            .all(tenantId, now) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT namespace, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
               FROM agent_memory_entries
               WHERE (expires_at IS NULL OR expires_at > ?)
               GROUP BY namespace
               ORDER BY last_updated DESC`,
            )
            .all(now) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      namespace: String(r['namespace']),
      entryCount: Number(r['cnt'] ?? 0),
      lastUpdatedAt: String(r['last_updated'] ?? ''),
    }));
  }

  public deleteAgentMemoryEntry(namespace: string, entryKey: string, tenantId?: string): boolean {
    const res =
      tenantId !== undefined
        ? this.db
            .prepare(
              'DELETE FROM agent_memory_entries WHERE tenant_scope = ? AND namespace = ? AND entry_key = ?',
            )
            .run(tenantId, namespace, entryKey)
        : this.db
            .prepare('DELETE FROM agent_memory_entries WHERE namespace = ? AND entry_key = ?')
            .run(namespace, entryKey);
    if (Number(res.changes ?? 0) > 0) {
      this.deleteMemoryFtsRow(namespace, entryKey, tenantId);
      return true;
    }
    return false;
  }

  public clearAgentMemoryNamespace(namespace: string, tenantId?: string): number {
    const res =
      tenantId !== undefined
        ? this.db
            .prepare('DELETE FROM agent_memory_entries WHERE tenant_scope = ? AND namespace = ?')
            .run(tenantId, namespace)
        : this.db.prepare('DELETE FROM agent_memory_entries WHERE namespace = ?').run(namespace);
    const changes = Number(res.changes ?? 0);
    if (changes > 0) this.clearMemoryFtsNamespace(namespace, tenantId);
    return changes;
  }

  /**
   * P53.4: Propose a correction/preference rule memory draft (status='proposed')
   * or directly activate it when `autoConfirm: true`.
   */
  public proposeAgentRuleMemory(input: {
    namespace: string;
    ruleText: string;
    entryKey?: string;
    source?: string;
    autoConfirm?: boolean;
    tenantId?: string | null;
  }): AgentMemoryEntryRecord {
    const ruleText = redactSensitiveText((input.ruleText ?? '').trim()).slice(0, 1200);
    if (!ruleText) throw new Error('Rule text must be non-empty');
    // BUG-119: Use deterministic content-hash key when entryKey is omitted so repeated
    // steering/consolidator proposals deduplicate idempotently and never downgrade active rules.
    const normalizedForHash = ruleText.toLowerCase().replace(/\s+/g, ' ');
    const entryKey = input.entryKey?.trim()
      || `rule:h_${createHash('sha256').update(normalizedForHash).digest('hex').slice(0, 12)}`;
    const existing = this.getAgentMemoryEntry(input.namespace, entryKey, input.tenantId ?? undefined);
    const keepActive = existing?.kind === 'rule' && existing.status === 'active';
    const nextStatus = input.autoConfirm || keepActive ? 'active' : 'proposed';
    return this.putAgentMemoryEntry({
      namespace: input.namespace,
      entryKey,
      kind: 'rule',
      status: nextStatus,
      value: {
        rule: ruleText,
        source: input.source?.trim() || 'user_correction',
        confirmed: nextStatus === 'active',
      },
      summary: ruleText.slice(0, 240),
      tenantId: input.tenantId ?? null,
    });
  }

  /**
   * P53.4: Confirm and activate a proposed rule memory entry.
   */
  public confirmAgentRuleMemory(
    namespace: string,
    entryKey: string,
    tenantId?: string,
  ): AgentMemoryEntryRecord | null {
    const existing = this.getAgentMemoryEntry(namespace, entryKey, tenantId);
    if (!existing) return null;
    const prevVal = existing.value && typeof existing.value === 'object' && !Array.isArray(existing.value)
      ? { ...(existing.value as Record<string, unknown>), confirmed: true, confirmedAt: new Date().toISOString() }
      : { rule: existing.summary ?? String(existing.value ?? ''), confirmed: true, confirmedAt: new Date().toISOString() };
    return this.putAgentMemoryEntry({
      namespace: existing.namespace,
      entryKey: existing.entryKey,
      kind: 'rule',
      status: 'active',
      value: prevVal,
      summary: existing.summary,
      tenantId: tenantId ?? existing.tenantId,
      expiresAt: existing.expiresAt,
    });
  }

  /**
   * P53.4: Three-tier hybrid memory retrieval (SQLite FTS5 + lexical fallback)
   * with tenant isolation, active-rule priority boost, and optional proposed-rule inclusion.
   */
  public searchAgentMemory(
    namespace: string,
    options: {
      query: string;
      kinds?: AgentMemoryKind[];
      includeProposed?: boolean;
      tenantId?: string;
      limit?: number;
    },
  ): AgentMemorySearchHit[] {
    const ns = assertValidMemoryNamespace(namespace);
    const limit = normalizeLimit(options.limit, 10, 50);
    const query = (options.query ?? '').trim();
    const now = new Date().toISOString();
    const allowedKinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
    const includeProposed = Boolean(options.includeProposed);

    const buildQueryTokens = (raw: string): string[] => {
      const toks = new Set<string>();
      for (const m of raw.toLowerCase().matchAll(/[a-z0-9_]{2,}/g)) toks.add(m[0]!);
      for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
        const seg = m[0]!;
        if (seg.length <= 2) toks.add(seg);
        else {
          for (let i = 0; i < seg.length - 1 && toks.size < 20; i += 1) toks.add(seg.slice(i, i + 2));
        }
      }
      return Array.from(toks).slice(0, 12);
    };

    const queryTokens = buildQueryTokens(query);

    // 1. Primary path: SQLite FTS5 BM25 search
    if (queryTokens.length > 0) {
      this.ensureMemoryFtsBackfilled();
      try {
        const matchExpr = queryTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        const where: string[] = [
          'f.namespace = ?',
          'f.searchable_text MATCH ?',
          '(e.expires_at IS NULL OR e.expires_at > ?)',
        ];
        const params: Array<string | number> = [ns, matchExpr, now];
        if (options.tenantId !== undefined) {
          where.push('e.tenant_scope = ?');
          params.push(options.tenantId);
        }
        if (!includeProposed) {
          where.push("e.status = 'active'");
        }
        params.push(Math.min(100, limit * 4));
        const rows = this.db
          .prepare(
            `SELECT e.*, bm25(agent_memory_fts) AS fts_rank
             FROM agent_memory_fts AS f
             JOIN agent_memory_entries AS e
               ON e.tenant_scope = f.tenant_scope
              AND e.namespace = f.namespace
              AND e.entry_key = f.entry_key
             WHERE ${where.join(' AND ')}
             ORDER BY fts_rank ASC, e.updated_at DESC
             LIMIT ?`,
          )
          .all(...params) as Array<Record<string, unknown>>;

        const ftsHits: AgentMemorySearchHit[] = [];
        for (const r of rows) {
          const entry = this.mapMemoryRow(r);
          if (allowedKinds && !allowedKinds.has(entry.kind)) continue;
          const rankVal = Number(r['fts_rank'] ?? 0);
          // bm25 is negative (more negative = better match); convert to positive score + rule boost
          const baseScore = Number.isFinite(rankVal) ? Math.max(0.1, 10 - rankVal) : 1;
          const ruleBoost = entry.kind === 'rule' && entry.status === 'active' ? 5 : 0;
          ftsHits.push({ entry, score: Number((baseScore + ruleBoost).toFixed(3)), matchSource: 'fts5' });
        }
        if (ftsHits.length > 0) {
          ftsHits.sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt));
          return ftsHits.slice(0, limit);
        }
      } catch {
        // Fall through to lexical fallback
      }
    }

    // 2. Fallback lexical scoring (also covers empty-query listing of active rules/memories)
    const allEntries = this.listAgentMemoryEntries(ns, {
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      limit: 200,
    }).filter((e) => {
      if (allowedKinds && !allowedKinds.has(e.kind)) return false;
      if (!includeProposed && e.status !== 'active') return false;
      return true;
    });

    const scored: AgentMemorySearchHit[] = [];
    for (const entry of allEntries) {
      if (queryTokens.length === 0) {
        const boost = entry.kind === 'rule' && entry.status === 'active' ? 5 : 1;
        scored.push({ entry, score: boost, matchSource: 'lexical' });
        continue;
      }
      const hay = `${entry.entryKey} ${entry.summary ?? ''} ${JSON.stringify(entry.value ?? '')}`.toLowerCase();
      let matched = 0;
      for (const tok of queryTokens) {
        if (hay.includes(tok.toLowerCase())) matched += 1;
      }
      if (matched > 0) {
        const ratio = matched / queryTokens.length;
        const ruleBoost = entry.kind === 'rule' && entry.status === 'active' ? 0.5 : 0;
        scored.push({ entry, score: Number((ratio + ruleBoost).toFixed(3)), matchSource: 'lexical' });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt));
    return scored.slice(0, limit);
  }

  public pruneExpiredAgentMemory(nowIso = new Date().toISOString()): number {
    const expired = this.db
      .prepare(
        `SELECT tenant_scope, namespace, entry_key
         FROM agent_memory_entries
         WHERE expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(nowIso) as Array<{ tenant_scope: string; namespace: string; entry_key: string }>;
    if (expired.length === 0) return 0;
    const res = this.db
      .prepare('DELETE FROM agent_memory_entries WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .run(nowIso);
    for (const row of expired) {
      this.deleteMemoryFtsRow(row.namespace, row.entry_key, row.tenant_scope);
    }
    return Number(res.changes ?? 0);
  }

  /**
   * BUG-018: Bound `agent_schedule_runs` table growth by pruning entries older than
   * `maxAgeDays` (default 30) and capping retained runs per schedule (`maxPerSchedule`, default 200).
   */
  public pruneOldScheduleRuns(options: {
    nowMs?: number;
    maxAgeDays?: number;
    maxPerSchedule?: number;
  } = {}): number {
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeDays = Math.max(1, Math.round(options.maxAgeDays ?? 30));
    const maxPerSchedule = Math.max(10, Math.round(options.maxPerSchedule ?? 200));
    const cutoffIso = new Date(nowMs - maxAgeDays * 86_400_000).toISOString();
    let deleted = Number(
      this.db
        .prepare('DELETE FROM agent_schedule_runs WHERE started_at < ?')
        .run(cutoffIso).changes ?? 0,
    );
    const overCap = this.db
      .prepare(
        `SELECT schedule_id FROM agent_schedule_runs
         GROUP BY schedule_id
         HAVING COUNT(*) > ?`,
      )
      .all(maxPerSchedule) as Array<{ schedule_id: string }>;
    for (const row of overCap) {
      const res = this.db
        .prepare(
          `DELETE FROM agent_schedule_runs
           WHERE schedule_id = ? AND id NOT IN (
             SELECT id FROM agent_schedule_runs
             WHERE schedule_id = ?
             ORDER BY started_at DESC, id DESC
             LIMIT ?
           )`,
        )
        .run(row.schedule_id, row.schedule_id, maxPerSchedule);
      deleted += Number(res.changes ?? 0);
    }
    return deleted;
  }
}
