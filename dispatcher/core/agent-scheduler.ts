import { randomUUID } from 'node:crypto';
import {
  assertValidTimezone,
  computeNextCronDate,
  parseCronExpression,
} from './cron-parser.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type {
  AgentMemoryEntryRecord,
  AgentMemoryKind,
  AgentScheduleRecord,
  AgentScheduleRunRecord,
  AgentScheduleStats,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleTargetKind,
  ScheduleTriggerKind,
  ScheduleTriggerReason,
  StateStore,
} from './state-store.js';
import { TERMINAL_TASK_STATUSES, type TaskAuditContext } from './types.js';
import type { WorkflowRunStartOptions } from './workflow-coordinator.js';

export interface ScheduledTaskView {
  run_id: string;
  artifacts?: Array<{ name: string; sizeBytes?: number; mimeType?: string }>;
  role?: string;
  status: string;
  timeout_seconds?: number;
  summary?: string | null;
  result?: Record<string, unknown> | null;
  error?: { code?: string; message: string } | null;
}

export interface ScheduledWorkflowRunView {
  runId: string;
  status: string;
  outputs?: Record<string, unknown> | null;
  error?: { code?: string; message: string } | null;
}

export interface PreflightCheckOutcome {
  shouldWake: boolean;
  summary?: string;
  payload?: Record<string, unknown>;
  cursorUpdates?: Record<string, unknown>;
  error?: string;
  raw?: Record<string, unknown>;
}

export interface CreateAgentScheduleInput {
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
}

export interface UpdateAgentScheduleInput {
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
}

export interface ScheduleMemorySnapshot {
  namespace: string;
  cursors: Record<string, unknown>;
  semantic: Array<{ key: string; value: unknown; summary: string | null }>;
  episodic: Array<{ key: string; value: unknown; summary: string | null; updatedAt: string }>;
}

export interface TriggerScheduleOptions {
  reason?: ScheduleTriggerReason;
  eventPayload?: Record<string, unknown>;
  skipPreflight?: boolean;
  forceBypassCircuit?: boolean;
  tenantId?: string;
  now?: Date;
}

export interface AgentScheduleView extends AgentScheduleRecord {
  inFlight: boolean;
  stats: AgentScheduleStats;
}

export interface AgentScheduleServiceDeps {
  stateStore: StateStore;
  dispatchTask: (
    rawRequest: Record<string, unknown>,
    opts?: { auditContext?: Partial<TaskAuditContext> },
  ) => Promise<ScheduledTaskView>;
  getTaskAsync: (
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ) => Promise<ScheduledTaskView | null>;
  cancelTask?: (runId: string) => Promise<unknown>;
  startWorkflowRun: (
    workflowId: string,
    options?: WorkflowRunStartOptions,
  ) => Promise<ScheduledWorkflowRunView>;
  getWorkflowRun?: (runId: string, tenantId?: string) => ScheduledWorkflowRunView | null;
  waitForWorkflowRun?: (
    runId: string,
    timeoutSeconds?: number,
    tenantId?: string,
  ) => Promise<ScheduledWorkflowRunView | null>;
  cancelWorkflowRun?: (runId: string, reason?: string, tenantId?: string) => Promise<unknown>;
  resolveAgentTarget?: (
    targetId: string,
  ) => { roleId: string; agentId?: string; memoryNamespace?: string } | null;
  defaultWorkspace: () => string;
  runPreflight?: (
    schedule: AgentScheduleRecord,
    memory: ScheduleMemorySnapshot,
  ) => Promise<PreflightCheckOutcome>;
  tickIntervalMs?: number;
  misfireGraceMs?: number;
}

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const DEFAULT_MISFIRE_GRACE_MS = 5 * 60_000;
const MIN_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 30 * 24 * 60 * 60;
const MAX_MEMORY_PROMPT_CHARS = 6_000;

function startOfUtcDayIso(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

function extractTokensUsed(obj: unknown): number {
  if (!obj || typeof obj !== 'object') return 0;
  const rec = obj as Record<string, unknown>;
  const direct = rec['tokens_used'] ?? rec['total_tokens'];
  if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0) {
    return Math.round(direct);
  }
  const usage = rec['usage'];
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>;
    const total = u['total_tokens'] ?? u['totalTokens'];
    if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
      return Math.round(total);
    }
    const prompt = Number(u['prompt_tokens'] ?? u['input_tokens'] ?? 0);
    const comp = Number(u['completion_tokens'] ?? u['output_tokens'] ?? 0);
    if (Number.isFinite(prompt + comp) && prompt + comp > 0) {
      return Math.round(prompt + comp);
    }
  }
  const stats = rec['stats'];
  if (stats && typeof stats === 'object') {
    const s = stats as Record<string, unknown>;
    const total = s['total_tokens'] ?? s['tokens_used'];
    if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
      return Math.round(total);
    }
  }
  return 0;
}

function extractRecord(obj: unknown, key: string): Record<string, unknown> | null {
  if (!obj || typeof obj !== 'object') return null;
  const val = (obj as Record<string, unknown>)[key];
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

export class AgentScheduleService {
  private readonly deps: AgentScheduleServiceDeps;
  private readonly tickIntervalMs: number;
  private readonly misfireGraceMs: number;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private lastMaintenanceAtMs = 0;
  private readonly inFlightBySchedule = new Map<
    string,
    { runSeqId: string; targetKind: ScheduleTargetKind; dispatchedRunId?: string }
  >();

  constructor(deps: AgentScheduleServiceDeps) {
    this.deps = deps;
    this.tickIntervalMs = Math.max(1000, deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    this.misfireGraceMs = Math.max(10_000, deps.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS);
  }

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // never crash process on background schedule tick
      });
    }, this.tickIntervalMs);
    this.timer.unref();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public isRunning(): boolean {
    return this.timer !== null && !this.stopped;
  }

  public computeNextRunAt(
    trigger: {
      triggerKind: ScheduleTriggerKind;
      cronExpr?: string | null;
      intervalSeconds?: number | null;
      timezone?: string;
    },
    fromDate: Date = new Date(),
  ): string | null {
    if (trigger.triggerKind === 'event') {
      return null;
    }
    if (trigger.triggerKind === 'interval') {
      const sec = trigger.intervalSeconds;
      if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < MIN_INTERVAL_SECONDS || sec > MAX_INTERVAL_SECONDS) {
        throw new Error(
          `intervalSeconds must be between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS}`,
        );
      }
      return new Date(fromDate.getTime() + Math.round(sec) * 1000).toISOString();
    }
    const expr = String(trigger.cronExpr ?? '').trim();
    if (!expr) {
      throw new Error('cronExpr is required when triggerKind is "cron"');
    }
    const tz = assertValidTimezone(trigger.timezone ?? 'UTC');
    const parsed = parseCronExpression(expr);
    return computeNextCronDate(parsed, fromDate, tz).toISOString();
  }

  private validateScheduleFields(fields: {
    targetKind: ScheduleTargetKind;
    targetId: string;
    triggerKind: ScheduleTriggerKind;
    cronExpr?: string | null;
    intervalSeconds?: number | null;
    eventType?: string | null;
    timezone?: string;
  }): { timezone: string } {
    if (!fields.targetId || !fields.targetId.trim()) {
      throw new Error('targetId is required');
    }
    const timezone = assertValidTimezone(fields.timezone ?? 'UTC');
    if (fields.triggerKind === 'cron') {
      if (!fields.cronExpr?.trim()) {
        throw new Error('cronExpr is required for cron schedules');
      }
      parseCronExpression(fields.cronExpr);
    } else if (fields.triggerKind === 'interval') {
      const sec = fields.intervalSeconds;
      if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < MIN_INTERVAL_SECONDS || sec > MAX_INTERVAL_SECONDS) {
        throw new Error(
          `intervalSeconds must be between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS}`,
        );
      }
    } else if (fields.triggerKind === 'event') {
      if (!fields.eventType?.trim()) {
        throw new Error('eventType is required for event schedules');
      }
    }
    return { timezone };
  }

  private toView(record: AgentScheduleRecord): AgentScheduleView {
    return {
      ...record,
      inFlight: this.inFlightBySchedule.has(record.scheduleId),
      stats: this.deps.stateStore.getScheduleStats(record.scheduleId),
    };
  }

  // ---- CRUD API ----

  public createSchedule(input: CreateAgentScheduleInput, tenantId?: string): AgentScheduleView {
    const { timezone } = this.validateScheduleFields({
      targetKind: input.targetKind,
      targetId: input.targetId,
      triggerKind: input.triggerKind,
      cronExpr: input.cronExpr,
      intervalSeconds: input.intervalSeconds,
      eventType: input.eventType,
      timezone: input.timezone,
    });
    const enabled = input.enabled !== false;
    const now = new Date();
    const nextRunAt = enabled
      ? this.computeNextRunAt(
          {
            triggerKind: input.triggerKind,
            cronExpr: input.cronExpr,
            intervalSeconds: input.intervalSeconds,
            timezone,
          },
          now,
        )
      : null;

    // Inherit agent memoryNamespace if bound to an agent that defines one.
    let memoryNamespace = input.memoryNamespace?.trim() || null;
    if (!memoryNamespace && input.targetKind === 'agent') {
      const resolved = this.deps.resolveAgentTarget?.(input.targetId);
      if (resolved?.memoryNamespace) {
        memoryNamespace = resolved.memoryNamespace;
      }
    }

    const created = this.deps.stateStore.createSchedule({
      ...input,
      timezone,
      memoryNamespace,
      nextRunAt,
      tenantId: tenantId ?? null,
    });
    return this.toView(created);
  }

  public getSchedule(scheduleId: string, tenantId?: string): AgentScheduleView | null {
    const rec = this.deps.stateStore.getSchedule(scheduleId, tenantId);
    return rec ? this.toView(rec) : null;
  }

  public listSchedules(
    filter: {
      tenantId?: string;
      enabled?: boolean;
      targetKind?: ScheduleTargetKind;
      triggerKind?: ScheduleTriggerKind;
      eventType?: string;
      limit?: number;
    } = {},
  ): AgentScheduleView[] {
    return this.deps.stateStore.listSchedules(filter).map((r) => this.toView(r));
  }

  public updateSchedule(
    scheduleId: string,
    patch: UpdateAgentScheduleInput,
    tenantId?: string,
  ): AgentScheduleView | null {
    const existing = this.deps.stateStore.getSchedule(scheduleId, tenantId);
    if (!existing) return null;

    const merged = {
      targetKind: patch.targetKind ?? existing.targetKind,
      targetId: patch.targetId ?? existing.targetId,
      triggerKind: patch.triggerKind ?? existing.triggerKind,
      cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
      intervalSeconds:
        patch.intervalSeconds !== undefined ? patch.intervalSeconds : existing.intervalSeconds,
      eventType: patch.eventType !== undefined ? patch.eventType : existing.eventType,
      timezone: patch.timezone ?? existing.timezone,
      enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
    };

    const { timezone } = this.validateScheduleFields(merged);

    const scheduleTimingChanged =
      patch.triggerKind !== undefined ||
      patch.cronExpr !== undefined ||
      patch.intervalSeconds !== undefined ||
      patch.timezone !== undefined ||
      patch.enabled !== undefined;

    let nextRunAt = existing.nextRunAt;
    if (scheduleTimingChanged) {
      nextRunAt = merged.enabled
        ? this.computeNextRunAt(
            {
              triggerKind: merged.triggerKind,
              cronExpr: merged.cronExpr,
              intervalSeconds: merged.intervalSeconds,
              timezone,
            },
            new Date(),
          )
        : null;
    }

    const updated = this.deps.stateStore.updateSchedule(
      scheduleId,
      {
        ...patch,
        timezone,
        nextRunAt,
      },
      tenantId,
    );
    return updated ? this.toView(updated) : null;
  }

  public deleteSchedule(scheduleId: string, tenantId?: string): boolean {
    this.inFlightBySchedule.delete(scheduleId);
    return this.deps.stateStore.deleteSchedule(scheduleId, tenantId);
  }

  public resetCircuit(scheduleId: string, tenantId?: string): AgentScheduleView | null {
    const existing = this.deps.stateStore.getSchedule(scheduleId, tenantId);
    if (!existing) return null;
    const nextRunAt =
      existing.enabled && existing.triggerKind !== 'event'
        ? this.computeNextRunAt(existing, new Date())
        : existing.nextRunAt;
    const updated = this.deps.stateStore.updateSchedule(
      scheduleId,
      {
        circuitState: 'closed',
        circuitOpenedAt: null,
        consecutiveFailures: 0,
        nextRunAt,
      },
      tenantId,
    );
    return updated ? this.toView(updated) : null;
  }

  public listScheduleRuns(
    scheduleId: string,
    options: { tenantId?: string; limit?: number } = {},
  ): AgentScheduleRunRecord[] {
    return this.deps.stateStore.listScheduleRuns(scheduleId, options);
  }

  // ---- Memory helpers ----

  public buildMemorySnapshot(namespace: string, tenantId?: string): ScheduleMemorySnapshot {
    const entries = this.deps.stateStore
      .listAgentMemoryEntries(namespace, {
        tenantId,
        limit: 40,
      })
      .filter((e) => e.status !== 'proposed');
    const cursors: Record<string, unknown> = {};
    const rules: ScheduleMemorySnapshot['semantic'] = [];
    const semantic: ScheduleMemorySnapshot['semantic'] = [];
    const episodic: ScheduleMemorySnapshot['episodic'] = [];
    for (const entry of entries) {
      if (entry.kind === 'cursor') {
        cursors[entry.entryKey] = entry.value;
      } else if (entry.kind === 'rule') {
        rules.push({ key: entry.entryKey, value: entry.value, summary: entry.summary });
      } else if (entry.kind === 'semantic') {
        semantic.push({ key: entry.entryKey, value: entry.value, summary: entry.summary });
      } else {
        episodic.push({
          key: entry.entryKey,
          value: entry.value,
          summary: entry.summary,
          updatedAt: entry.updatedAt,
        });
      }
    }
    return {
      namespace,
      cursors,
      semantic: [...rules, ...semantic].slice(0, 15),
      episodic: episodic.slice(0, 10),
    };
  }

  public formatMemoryPromptBlock(snapshot: ScheduleMemorySnapshot): string {
    const hasCursors = Object.keys(snapshot.cursors).length > 0;
    if (!hasCursors && snapshot.semantic.length === 0 && snapshot.episodic.length === 0) {
      return '';
    }
    const lines: string[] = [
      `## Persistent Agent Memory (namespace: ${snapshot.namespace})`,
    ];
    if (hasCursors) {
      lines.push('### Watermarks / Cursors');
      lines.push('```json');
      lines.push(JSON.stringify(snapshot.cursors, null, 2));
      lines.push('```');
    }
    if (snapshot.semantic.length > 0) {
      lines.push('### Learned Rules & Facts');
      for (const item of snapshot.semantic) {
        const val = typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
        lines.push(`- **${item.key}**: ${item.summary ?? val}`);
      }
    }
    if (snapshot.episodic.length > 0) {
      lines.push('### Recent Run History');
      for (const item of snapshot.episodic.slice(0, 5)) {
        const val = item.summary ?? (typeof item.value === 'string' ? item.value : JSON.stringify(item.value));
        lines.push(`- [${item.updatedAt}] **${item.key}**: ${val}`);
      }
    }
    const full = lines.join('\n');
    return full.length > MAX_MEMORY_PROMPT_CHARS
      ? `${full.slice(0, MAX_MEMORY_PROMPT_CHARS)}\n...(truncated)`
      : full;
  }

  private persistMemoryUpdates(
    namespace: string,
    updates: Record<string, unknown> | null,
    kind: AgentMemoryKind,
    tenantId?: string | null,
  ): void {
    if (!updates) return;
    for (const [key, value] of Object.entries(updates)) {
      try {
        this.deps.stateStore.putAgentMemoryEntry({
          namespace,
          entryKey: key,
          kind,
          value,
          tenantId: tenantId ?? null,
        });
      } catch {
        // Never fail a completed schedule run over an invalid key/size in optional memory_updates
      }
    }
  }

  // ---- Preflight execution (Zero-Token deterministic gate) ----

  private async executeDefaultPreflight(
    schedule: AgentScheduleRecord,
    memory: ScheduleMemorySnapshot,
  ): Promise<PreflightCheckOutcome> {
    const rawTool = schedule.preflightTool!.trim();
    const isCustomShorthand = rawTool.startsWith('custom:');
    const toolName = isCustomShorthand ? 'custom_tool_run' : rawTool;

    let toolArgs: Record<string, unknown>;
    if (isCustomShorthand) {
      toolArgs = {
        name: rawTool.slice('custom:'.length).trim(),
        args: {
          ...schedule.preflightArgs,
          _memory: memory,
        },
      };
    } else if (toolName === 'custom_tool_run') {
      const base = { ...schedule.preflightArgs };
      const nested =
        base['args'] && typeof base['args'] === 'object' && !Array.isArray(base['args'])
          ? (base['args'] as Record<string, unknown>)
          : {};
      toolArgs = {
        ...base,
        args: {
          ...nested,
          _memory: memory,
        },
      };
    } else {
      toolArgs = { ...schedule.preflightArgs, _memory: memory };
    }

    const auditContext: Partial<TaskAuditContext> = {
      initiator: 'system',
      initiatorId: `schedule:${schedule.scheduleId}`,
      traceId: `tr_sch_${randomUUID().slice(0, 12)}`,
      tenantId: schedule.tenantId ?? null,
      ...(schedule.tenantId ? {} : { platformOperator: true }),
    };

    const res = await this.deps.dispatchTask(
      {
        role: 'general/tool_runner',
        target_node: 'local',
        task: `Preflight check for schedule '${schedule.name}' (${toolName})`,
        wait_seconds: 25,
        inputs: {
          workspace: this.deps.defaultWorkspace(),
          tool: toolName,
          tool_args: toolArgs,
        },
      },
      { auditContext },
    );

    if (res.status !== 'succeeded') {
      return {
        shouldWake: false,
        error: res.error?.message ?? `Preflight tool failed with status '${res.status}'`,
        raw: res.result ?? undefined,
      };
    }

    let parsedObj: Record<string, unknown> = res.result ? { ...res.result } : {};
    const statsObj = extractRecord(parsedObj, 'stats');
    if (statsObj && typeof statsObj['stdout_preview'] === 'string') {
      const preview = statsObj['stdout_preview'].trim();
      if (preview.startsWith('{')) {
        try {
          const parsed = JSON.parse(preview) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedObj = { ...parsedObj, ...(parsed as Record<string, unknown>) };
          }
        } catch {
          // keep raw parsedObj
        }
      }
    }

    if (parsedObj['ok'] === false) {
      return {
        shouldWake: false,
        error:
          typeof parsedObj['error'] === 'string'
            ? parsedObj['error']
            : 'Preflight tool returned ok=false',
        raw: parsedObj,
      };
    }

    const shouldWakeRaw =
      parsedObj['should_wake'] ??
      parsedObj['shouldWake'] ??
      statsObj?.['should_wake'] ??
      statsObj?.['shouldWake'];
    const shouldWake = shouldWakeRaw !== false;
    const summary =
      typeof parsedObj['summary'] === 'string'
        ? parsedObj['summary']
        : typeof statsObj?.['summary'] === 'string'
          ? statsObj['summary']
          : undefined;
    const payload =
      extractRecord(parsedObj, 'payload') ??
      (statsObj ? extractRecord(statsObj, 'payload') : undefined) ??
      undefined;
    const cursorUpdates =
      extractRecord(parsedObj, 'cursor_updates') ??
      extractRecord(parsedObj, 'cursorUpdates') ??
      (statsObj
        ? extractRecord(statsObj, 'cursor_updates') ?? extractRecord(statsObj, 'cursorUpdates')
        : undefined) ??
      undefined;

    return {
      shouldWake,
      summary,
      payload,
      cursorUpdates,
      raw: parsedObj,
    };
  }

  // ---- Scheduling Loop & Execution ----

  public async tick(now: Date = new Date()): Promise<AgentScheduleRunRecord[]> {
    if (this.ticking || this.stopped) return [];
    this.ticking = true;
    const results: AgentScheduleRunRecord[] = [];
    try {
      // BUG-018: Hourly best-effort maintenance to prune expired memories and aged schedule/team run logs
      const nowMs = now.getTime();
      if (nowMs - this.lastMaintenanceAtMs >= 3_600_000) {
        this.lastMaintenanceAtMs = nowMs;
        try {
          this.deps.stateStore.pruneExpiredAgentMemory(now.toISOString());
          this.deps.stateStore.pruneOldScheduleRuns({ nowMs });
          this.deps.stateStore.pruneOldTeamRuns({ nowMs });
        } catch {
          // Maintenance must never interrupt scheduling ticks
        }
      }
      const due = this.deps.stateStore.listDueSchedules(now.toISOString(), 50);
      for (const schedule of due) {
        if (this.stopped) break;
        const scheduledAtMs = schedule.nextRunAt ? Date.parse(schedule.nextRunAt) : now.getTime();
        const lagMs = now.getTime() - scheduledAtMs;

        // Always advance nextRunAt first so crashes or slow runs cannot fire duplicates.
        let nextRunAt: string | null = null;
        try {
          nextRunAt = this.computeNextRunAt(schedule, now);
        } catch {
          // Disable malformed schedule defensively
          this.deps.stateStore.updateSchedule(schedule.scheduleId, {
            enabled: false,
            nextRunAt: null,
            lastStatus: 'failed',
          });
          continue;
        }
        this.deps.stateStore.updateSchedule(schedule.scheduleId, { nextRunAt });

        if (schedule.misfirePolicy === 'skip_stale' && lagMs > this.misfireGraceMs) {
          continue;
        }

        const run = await this.executeSchedule(schedule, {
          reason: 'scheduled',
          now,
        });
        results.push(run);
      }
    } finally {
      this.ticking = false;
    }
    return results;
  }

  public async triggerNow(
    scheduleId: string,
    options: TriggerScheduleOptions = {},
  ): Promise<AgentScheduleRunRecord> {
    const schedule = this.deps.stateStore.getSchedule(scheduleId, options.tenantId);
    if (!schedule) {
      throw new Error(`Schedule '${scheduleId}' not found`);
    }
    return this.executeSchedule(schedule, {
      ...options,
      reason: options.reason ?? 'manual',
    });
  }

  public async emitEvent(
    eventType: string,
    payload: Record<string, unknown> = {},
    tenantId?: string | null,
  ): Promise<AgentScheduleRunRecord[]> {
    const cleanEvent = eventType.trim();
    if (!cleanEvent) return [];
    // BUG-120: Strictly isolate event delivery by tenant scope. Platform events (tenantId == null)
    // match ONLY platform-owned schedules (tenant_id IS NULL) and never fire or leak to tenant schedules.
    const effectiveTenantScope: string | null =
      typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : null;
    const matching = this.deps.stateStore.listSchedules({
      enabled: true,
      triggerKind: 'event',
      eventType: cleanEvent,
      tenantId: effectiveTenantScope,
    });
    const runs: AgentScheduleRunRecord[] = [];
    for (const schedule of matching) {
      if (schedule.circuitState === 'open') continue;
      try {
        const run = await this.executeSchedule(schedule, {
          reason: 'event',
          eventPayload: { eventType: cleanEvent, ...payload },
        });
        runs.push(run);
      } catch {
        // BUG-125: Isolate per-schedule failures so one broken listener never starves sibling schedules.
      }
    }
    return runs;
  }

  private async executeSchedule(
    schedule: AgentScheduleRecord,
    options: TriggerScheduleOptions,
  ): Promise<AgentScheduleRunRecord> {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const reason: ScheduleTriggerReason = options.reason ?? 'scheduled';

    // 1. Circuit breaker guard
    if (schedule.circuitState === 'open' && !options.forceBypassCircuit) {
      return this.deps.stateStore.recordScheduleRun({
        scheduleId: schedule.scheduleId,
        triggerReason: reason,
        status: 'circuit_open',
        summary: `Circuit breaker is open after ${schedule.consecutiveFailures} consecutive failures. Reset circuit to resume.`,
        tenantId: schedule.tenantId,
        startedAt: nowIso,
        finishedAt: nowIso,
      });
    }

    // 2. Overlap guard
    const existingFlight = this.inFlightBySchedule.get(schedule.scheduleId);
    if (existingFlight) {
      if (schedule.overlapPolicy === 'skip') {
        return this.deps.stateStore.recordScheduleRun({
          scheduleId: schedule.scheduleId,
          triggerReason: reason,
          status: 'overlap_skipped',
          summary: `Skipped overlapping trigger while run '${existingFlight.runSeqId}' is still active.`,
          tenantId: schedule.tenantId,
          startedAt: nowIso,
          finishedAt: nowIso,
        });
      }
      if (schedule.overlapPolicy === 'cancel_previous' && existingFlight.dispatchedRunId) {
        if (existingFlight.targetKind === 'workflow') {
          await this.deps.cancelWorkflowRun
            ?.(existingFlight.dispatchedRunId, 'Cancelled by schedule overlap_policy=cancel_previous', schedule.tenantId ?? undefined)
            .catch(() => {});
        } else {
          await this.deps.cancelTask?.(existingFlight.dispatchedRunId).catch(() => {});
        }
      }
    }

    // 3. Daily run & token budget guard
    const dayStartIso = startOfUtcDayIso(now);
    const wakesToday = this.deps.stateStore.countDailyScheduleWakes(schedule.scheduleId, dayStartIso);
    if (wakesToday >= schedule.maxDailyRuns) {
      return this.deps.stateStore.recordScheduleRun({
        scheduleId: schedule.scheduleId,
        triggerReason: reason,
        status: 'budget_blocked',
        summary: `Daily run cap reached (${wakesToday}/${schedule.maxDailyRuns} wakes today).`,
        tenantId: schedule.tenantId,
        startedAt: nowIso,
        finishedAt: nowIso,
      });
    }
    if (schedule.dailyTokenBudget != null) {
      const tokensToday = this.deps.stateStore.sumDailyScheduleTokens(
        schedule.scheduleId,
        dayStartIso,
      );
      if (tokensToday >= schedule.dailyTokenBudget) {
        return this.deps.stateStore.recordScheduleRun({
          scheduleId: schedule.scheduleId,
          triggerReason: reason,
          status: 'budget_blocked',
          summary: `Daily token budget reached (${tokensToday}/${schedule.dailyTokenBudget} tokens today).`,
          tenantId: schedule.tenantId,
          startedAt: nowIso,
          finishedAt: nowIso,
        });
      }
    }

    const runSeqId = `srun_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const flightEntry = {
      runSeqId,
      targetKind: schedule.targetKind,
      dispatchedRunId: undefined as string | undefined,
    };
    this.inFlightBySchedule.set(schedule.scheduleId, flightEntry);

    try {
      const memorySnapshot = this.buildMemorySnapshot(
        schedule.memoryNamespace,
        schedule.tenantId ?? undefined,
      );

      // 4. Optional zero-token deterministic preflight gate
      let preflightOutcome: PreflightCheckOutcome | null = null;
      if (schedule.preflightTool && !options.skipPreflight) {
        preflightOutcome = this.deps.runPreflight
          ? await this.deps.runPreflight(schedule, memorySnapshot)
          : await this.executeDefaultPreflight(schedule, memorySnapshot);

        if (preflightOutcome.cursorUpdates) {
          this.persistMemoryUpdates(
            schedule.memoryNamespace,
            preflightOutcome.cursorUpdates,
            'cursor',
            schedule.tenantId,
          );
        }

        if (preflightOutcome.error) {
          return this.handleScheduleFailure(
            schedule,
            runSeqId,
            reason,
            nowIso,
            `Preflight failed: ${preflightOutcome.error}`,
            preflightOutcome.raw ?? null,
          );
        }

        if (!preflightOutcome.shouldWake) {
          const finishedIso = new Date().toISOString();
          this.deps.stateStore.updateSchedule(schedule.scheduleId, {
            lastPreflightSkippedAt: finishedIso,
            lastStatus: 'preflight_skipped',
          });
          return this.deps.stateStore.recordScheduleRun({
            runSeqId,
            scheduleId: schedule.scheduleId,
            triggerReason: reason,
            status: 'preflight_skipped',
            preflightResult: preflightOutcome.raw ?? { should_wake: false },
            tokensUsed: 0,
            summary: preflightOutcome.summary ?? 'Preflight determined no wake needed ($0 tokens).',
            tenantId: schedule.tenantId,
            startedAt: nowIso,
            finishedAt: finishedIso,
          });
        }
      }

      // 5. Record dispatched run & wake target
      this.deps.stateStore.recordScheduleRun({
        runSeqId,
        scheduleId: schedule.scheduleId,
        triggerReason: reason,
        status: 'dispatched',
        preflightResult: preflightOutcome?.raw ?? null,
        summary: `Waking ${schedule.targetKind} '${schedule.targetId}'`,
        tenantId: schedule.tenantId,
        startedAt: nowIso,
      });

      const mergedInputs: Record<string, unknown> = {
        ...schedule.inputs,
        ...(preflightOutcome?.payload ?? {}),
        ...(options.eventPayload ? { _event: options.eventPayload } : {}),
        _schedule: {
          scheduleId: schedule.scheduleId,
          name: schedule.name,
          triggerReason: reason,
          runSeqId,
          triggeredAt: nowIso,
        },
        _memory: memorySnapshot,
      };

      const auditContext: Partial<TaskAuditContext> = {
        initiator: 'system',
        initiatorId: `schedule:${schedule.scheduleId}`,
        traceId: `tr_sch_${randomUUID().slice(0, 12)}`,
        tenantId: schedule.tenantId ?? null,
        ...(schedule.tenantId ? {} : { platformOperator: true }),
      };

      let dispatchedRunId: string | null = null;
      let succeeded = false;
      let tokensUsed = 0;
      let summary = '';
      let structuredOutput: Record<string, unknown> | null = null;

      if (schedule.targetKind === 'workflow') {
        let wfRun = await this.deps.startWorkflowRun(schedule.targetId, {
          ...(schedule.targetVersion ? { version: schedule.targetVersion } : {}),
          inputs: mergedInputs,
          ...(schedule.tenantId ? { tenantId: schedule.tenantId } : {}),
          ...(auditContext.traceId ? { traceId: auditContext.traceId } : {}),
        });
        dispatchedRunId = wfRun.runId;
        flightEntry.dispatchedRunId = wfRun.runId;
        if (
          this.deps.waitForWorkflowRun &&
          (wfRun.status === 'queued' || wfRun.status === 'running')
        ) {
          const waited = await this.deps.waitForWorkflowRun(
            wfRun.runId,
            300,
            schedule.tenantId ?? undefined,
          );
          if (waited) wfRun = waited;
        }
        succeeded =
          wfRun.status === 'succeeded' ||
          wfRun.status === 'waiting_approval' ||
          wfRun.status === 'awaiting_approval';
        summary =
          wfRun.status === 'waiting_approval' || wfRun.status === 'awaiting_approval'
            ? `Workflow '${wfRun.runId}' paused at human approval gate.`
            : wfRun.error
              ? `Workflow '${wfRun.runId}' failed: ${wfRun.error.message}`
              : `Workflow '${wfRun.runId}' completed (${wfRun.status}).`;
        structuredOutput = wfRun.outputs ?? null;
        tokensUsed = extractTokensUsed(wfRun.outputs);
      } else {
        const resolved = this.deps.resolveAgentTarget?.(schedule.targetId);
        const roleId = resolved?.roleId ?? schedule.targetId;
        const agentId = resolved?.agentId;
        const memoryBlock = this.formatMemoryPromptBlock(memorySnapshot);
        const basePrompt =
          schedule.taskPrompt?.trim() ||
          `Execute scheduled resident check for '${schedule.name}'.`;
        const fullPrompt = memoryBlock ? `${memoryBlock}\n\n---\n\n${basePrompt}` : basePrompt;

        let taskRes = await this.deps.dispatchTask(
          {
            role: roleId,
            ...(agentId ? { agent_id: agentId } : {}),
            task: fullPrompt,
            wait_seconds: 25,
            inputs: {
              extra: mergedInputs,
            },
          },
          { auditContext },
        );
        dispatchedRunId = taskRes.run_id;
        flightEntry.dispatchedRunId = taskRes.run_id;

        // Poll briefly if still active (up to 10 minutes or until terminal)
        const deadline = Date.now() + 10 * 60_000;
        while (
          !TERMINAL_TASK_STATUSES.has(taskRes.status as never) &&
          Date.now() < deadline &&
          !this.stopped
        ) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const refreshed = await this.deps.getTaskAsync(taskRes.run_id, auditContext);
          if (!refreshed) break;
          taskRes = refreshed;
        }

        succeeded = taskRes.status === 'succeeded';
        summary = succeeded
          ? redactSensitiveText(taskRes.summary || `Task '${taskRes.run_id}' succeeded.`)
          : redactSensitiveText(
              taskRes.error?.message || taskRes.summary || `Task '${taskRes.run_id}' ended with '${taskRes.status}'.`,
            );
        structuredOutput = taskRes.result ?? null;
        tokensUsed = extractTokensUsed(taskRes.result);
      }

      const finishedIso = new Date().toISOString();
      if (succeeded) {
        // Persist optional cursor/memory updates & episodic run summary.
        this.persistMemoryUpdates(
          schedule.memoryNamespace,
          extractRecord(structuredOutput, 'cursor_updates') ??
            extractRecord(structuredOutput, 'cursorUpdates'),
          'cursor',
          schedule.tenantId,
        );
        this.persistMemoryUpdates(
          schedule.memoryNamespace,
          extractRecord(structuredOutput, 'memory_updates') ??
            extractRecord(structuredOutput, 'memoryUpdates'),
          'semantic',
          schedule.tenantId,
        );
        try {
          this.deps.stateStore.putAgentMemoryEntry({
            namespace: schedule.memoryNamespace,
            entryKey: 'last_run_summary',
            kind: 'episodic',
            value: {
              runSeqId,
              dispatchedRunId,
              status: 'succeeded',
              summary: summary.slice(0, 500),
              finishedAt: finishedIso,
            },
            summary: summary.slice(0, 300),
            tenantId: schedule.tenantId,
          });
        } catch {
          // non-fatal
        }

        this.deps.stateStore.updateSchedule(schedule.scheduleId, {
          consecutiveFailures: 0,
          circuitState: 'closed',
          circuitOpenedAt: null,
          lastRunAt: finishedIso,
          lastRunId: dispatchedRunId,
          lastStatus: 'succeeded',
        });

        const updatedRun = this.deps.stateStore.updateScheduleRun(runSeqId, {
          status: 'succeeded',
          dispatchedRunId,
          tokensUsed,
          summary,
          finishedAt: finishedIso,
        });
        return updatedRun!;
      }

      return this.handleScheduleFailure(
        schedule,
        runSeqId,
        reason,
        nowIso,
        summary,
        preflightOutcome?.raw ?? null,
        dispatchedRunId,
        tokensUsed,
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.handleScheduleFailure(
        schedule,
        runSeqId,
        reason,
        nowIso,
        msg,
        null,
        flightEntry.dispatchedRunId ?? null,
        0,
        Boolean(flightEntry.dispatchedRunId),
      );
    } finally {
      this.inFlightBySchedule.delete(schedule.scheduleId);
    }
  }

  private handleScheduleFailure(
    schedule: AgentScheduleRecord,
    runSeqId: string,
    reason: ScheduleTriggerReason,
    startedIso: string,
    errorMessage: string,
    preflightResult: Record<string, unknown> | null,
    dispatchedRunId: string | null = null,
    tokensUsed = 0,
    alreadyRecorded = false,
  ): AgentScheduleRunRecord {
    const finishedIso = new Date().toISOString();
    const latest = this.deps.stateStore.getSchedule(schedule.scheduleId) ?? schedule;
    const nextFailures = latest.consecutiveFailures + 1;
    const shouldTrip = nextFailures >= latest.maxConsecutiveFailures;

    this.deps.stateStore.updateSchedule(schedule.scheduleId, {
      consecutiveFailures: nextFailures,
      circuitState: shouldTrip ? 'open' : latest.circuitState,
      circuitOpenedAt: shouldTrip ? finishedIso : latest.circuitOpenedAt,
      lastRunAt: finishedIso,
      lastRunId: dispatchedRunId ?? latest.lastRunId,
      lastStatus: shouldTrip ? 'circuit_open' : 'failed',
    });

    const summary = shouldTrip
      ? `${errorMessage} [circuit breaker opened after ${nextFailures}/${latest.maxConsecutiveFailures} consecutive failures]`
      : errorMessage;

    if (alreadyRecorded) {
      const updated = this.deps.stateStore.updateScheduleRun(runSeqId, {
        status: 'failed',
        dispatchedRunId,
        tokensUsed,
        summary,
        finishedAt: finishedIso,
      });
      if (updated) return updated;
    }

    return this.deps.stateStore.recordScheduleRun({
      runSeqId,
      scheduleId: schedule.scheduleId,
      triggerReason: reason,
      status: 'failed',
      preflightResult,
      dispatchedRunId,
      tokensUsed,
      summary,
      tenantId: schedule.tenantId,
      startedAt: startedIso,
      finishedAt: finishedIso,
    });
  }
}
