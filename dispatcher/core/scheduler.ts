import { EventEmitter } from 'node:events';
import type {
  PressureLevel,
  ResourceMonitor,
  ResourceSnapshot,
  TaskStatus,
} from './types.js';
import { TERMINAL_TASK_STATUSES } from './types.js';

export interface QueuedJob {
  runId: string;
  kind: 'model' | 'tool';
  affinityKey: string;
  priority: number;
  enqueuedAt: number;
  timeoutMs: number;
  execute: (signal: AbortSignal) => Promise<void>;
  /** Re-check persisted task state after asynchronous admission and immediately before launch. */
  shouldEnqueue?: () => boolean;
  /** Canonical role identity used for fair scheduling and per-node concurrency limits. */
  roleKey?: string;
  /** Maximum concurrently active tasks for roleKey on this node; null means uncapped. */
  roleConcurrencyLimit?: number | null;
}

export interface SchedulerConfig {
  maxQueueSize: number;
  activeModelWorkers: number;
  activeToolWorkers: number;
  degradeOnWarnTo: number;
  degradeOnCriticalTo: number;
  maxStarvationMs: number;
}

export interface RoleQueueStats {
  roleKey: string;
  priority: number;
  active: number;
  queued: number;
  concurrencyLimit: number | null;
}

export interface SchedulerStats {
  queuedTotal: number;
  queuedModel: number;
  queuedTool: number;
  activeModel: number;
  activeTool: number;
  maxQueueSize: number;
  effectiveModelLimit: number;
  activeToolLimit: number;
  pressureLevel: PressureLevel;
  lastResourceSnapshot: ResourceSnapshot | null;
  fairnessPolicy: 'priority_then_role_round_robin';
  maxStarvationMs: number;
  roleQueues: RoleQueueStats[];
}

export class QueueBackpressureError extends Error {
  public readonly code: 'queue_full' | 'resource_pressure_critical';

  constructor(code: 'queue_full' | 'resource_pressure_critical', message: string) {
    super(message);
    this.name = 'QueueBackpressureError';
    this.code = code;
  }
}

export class TaskScheduler {
  private readonly cfg: SchedulerConfig;
  private readonly resourceMonitor: ResourceMonitor;
  private readonly queue: QueuedJob[] = [];
  private readonly activeControllers = new Map<
    string,
    {
      kind: 'model' | 'tool';
      controller: AbortController;
      timedOut: boolean;
      roleKey: string | null;
      priority: number;
      roleConcurrencyLimit: number | null;
    }
  >();
  private readonly activeByRole = new Map<string, number>();
  private readonly roleConcurrencyOverrides = new Map<string, number>();
  private readonly lastScheduledRole = new Map<'model' | 'tool', string>();
  private readonly events = new EventEmitter();
  private lastModelAffinity: string | null = null;
  private activeModel = 0;
  private activeTool = 0;
  private lastSnapshot: ResourceSnapshot | null = null;
  private lastSampleAt = 0;
  private pumping = false;
  private pumpRequested = false;

  constructor(cfg: SchedulerConfig, resourceMonitor: ResourceMonitor) {
    this.cfg = cfg;
    this.resourceMonitor = resourceMonitor;
    this.events.setMaxListeners(200);
  }

  public async refreshResourcePressure(force = false): Promise<ResourceSnapshot> {
    const now = Date.now();
    if (!force && this.lastSnapshot && now - this.lastSampleAt < 5000) {
      return this.lastSnapshot;
    }
    this.lastSnapshot = await this.resourceMonitor.sample();
    this.lastSampleAt = now;
    return this.lastSnapshot;
  }

  private getEffectiveModelLimit(level: PressureLevel): number {
    if (level === 'critical') return this.cfg.degradeOnCriticalTo;
    if (level === 'warn') return this.cfg.degradeOnWarnTo;
    return this.cfg.activeModelWorkers;
  }

  public getRoleConcurrencyOverride(roleKey: string): number | null {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(roleKey) || roleKey.includes('..') || roleKey.includes('//') || roleKey.includes('/./')) {
      throw new RangeError('Invalid role key');
    }
    return this.roleConcurrencyOverrides.get(roleKey) ?? null;
  }

  public setRoleConcurrencyOverride(roleKey: string, limit: number | null): number | null {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(roleKey) || roleKey.includes('..') || roleKey.includes('//') || roleKey.includes('/./')
      || (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 64))) {
      throw new RangeError('Role concurrency override must be null or an integer between 1 and 64');
    }
    const previous = this.roleConcurrencyOverrides.get(roleKey) ?? null;
    if (limit === null) this.roleConcurrencyOverrides.delete(roleKey);
    else this.roleConcurrencyOverrides.set(roleKey, limit);
    void this.pump().catch(() => {});
    return previous;
  }

  public getStats(): SchedulerStats {
    const level = this.lastSnapshot?.pressureLevel ?? 'normal';
    const queuedModel = this.queue.filter((j) => j.kind === 'model').length;
    const queuedTool = this.queue.length - queuedModel;
    const roleStats = new Map<string, RoleQueueStats>();
    const ensureRole = (roleKey: string, priority: number, concurrencyLimit: number | null) => {
      const effectiveConcurrencyLimit = this.roleConcurrencyOverrides.get(roleKey) ?? concurrencyLimit;
      let entry = roleStats.get(roleKey);
      if (!entry) {
        entry = { roleKey, priority, active: 0, queued: 0, concurrencyLimit: effectiveConcurrencyLimit };
        roleStats.set(roleKey, entry);
      } else {
        entry.priority = Math.max(entry.priority, priority);
        if (entry.concurrencyLimit === null && effectiveConcurrencyLimit !== null) {
          entry.concurrencyLimit = effectiveConcurrencyLimit;
        }
      }
      return entry;
    };
    for (const active of this.activeControllers.values()) {
      if (!active.roleKey) continue;
      ensureRole(active.roleKey, active.priority, active.roleConcurrencyLimit).active += 1;
    }
    for (const queued of this.queue) {
      if (!queued.roleKey) continue;
      ensureRole(queued.roleKey.trim(), queued.priority, queued.roleConcurrencyLimit ?? null).queued += 1;
    }
    return {
      queuedTotal: this.queue.length,
      queuedModel,
      queuedTool,
      activeModel: this.activeModel,
      activeTool: this.activeTool,
      maxQueueSize: this.cfg.maxQueueSize,
      effectiveModelLimit: this.getEffectiveModelLimit(level),
      activeToolLimit: this.cfg.activeToolWorkers,
      pressureLevel: level,
      lastResourceSnapshot: this.lastSnapshot,
      fairnessPolicy: 'priority_then_role_round_robin',
      maxStarvationMs: this.cfg.maxStarvationMs,
      roleQueues: Array.from(roleStats.values()).sort((a, b) => a.roleKey.localeCompare(b.roleKey)),
    };
  }

  public getQueuePosition(runId: string): number | null {
    const idx = this.queue.findIndex((j) => j.runId === runId);
    return idx >= 0 ? idx + 1 : null;
  }

  public async enqueue(job: QueuedJob): Promise<number> {
    if (!Number.isSafeInteger(job.priority) || job.priority < -10 || job.priority > 10) {
      throw new RangeError('Queued job priority must be an integer between -10 and 10');
    }
    if (job.roleKey !== undefined && (!job.roleKey.trim() || job.roleKey.length > 128)) {
      throw new RangeError('Queued job roleKey must be non-empty and at most 128 characters');
    }
    if (job.roleConcurrencyLimit !== undefined && job.roleConcurrencyLimit !== null
      && (!Number.isSafeInteger(job.roleConcurrencyLimit) || job.roleConcurrencyLimit < 1 || job.roleConcurrencyLimit > 64)) {
      throw new RangeError('roleConcurrencyLimit must be null or an integer between 1 and 64');
    }
    if (job.shouldEnqueue && !job.shouldEnqueue()) return 0;
    const existingIndex = this.queue.findIndex((queued) => queued.runId === job.runId);
    if (existingIndex >= 0) return existingIndex + 1;
    if (this.activeControllers.has(job.runId) && !job.shouldEnqueue) return 0;

    const snapshot = await this.refreshResourcePressure();
    if (job.shouldEnqueue && !job.shouldEnqueue()) return 0;
    const queuedAgain = this.queue.findIndex((queued) => queued.runId === job.runId);
    if (queuedAgain >= 0) return queuedAgain + 1;
    if (this.activeControllers.has(job.runId) && !job.shouldEnqueue) return 0;
    if (snapshot.pressureLevel === 'critical' && job.kind === 'model') {
      throw new QueueBackpressureError(
        'resource_pressure_critical',
        `System resource pressure is CRITICAL (${snapshot.detail ?? 'memory exhausted'}); refusing new model task`,
      );
    }
    if (this.queue.length >= this.cfg.maxQueueSize) {
      throw new QueueBackpressureError(
        'queue_full',
        `Dispatcher queue is full (${this.queue.length}/${this.cfg.maxQueueSize})`,
      );
    }

    this.queue.push(job);
    const pos = this.queue.length;
    void this.pump().catch(() => {});
    return pos;
  }

  public notifyTerminal(runId: string, status: TaskStatus): void {
    if (TERMINAL_TASK_STATUSES.has(status)) {
      this.events.emit(`terminal:${runId}`, status);
      this.events.emit('terminal:any', { runId, status });
    }
  }

  public waitForTerminal(
    runId: string,
    isAlreadyTerminal: () => boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    if (isAlreadyTerminal()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (completed: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.events.off(`terminal:${runId}`, onTerminal);
        resolve(completed);
      };
      const onTerminal = () => finish(true);
      const timer = setTimeout(() => finish(isAlreadyTerminal()), timeoutMs);
      this.events.once(`terminal:${runId}`, onTerminal);
      if (isAlreadyTerminal()) finish(true);
    });
  }

  public waitForMultiple(
    runIds: string[],
    mode: 'any' | 'all',
    getStatus: (runId: string) => TaskStatus | null,
    timeoutMs: number,
  ): Promise<boolean> {
    const isSatisfied = (): boolean => {
      const states = runIds.map((id) => getStatus(id));
      if (mode === 'all') {
        return states.every((s) => s !== null && TERMINAL_TASK_STATUSES.has(s));
      }
      return states.some((s) => s !== null && TERMINAL_TASK_STATUSES.has(s));
    };

    if (isSatisfied()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);

    const idSet = new Set(runIds);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (satisfied: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.events.off('terminal:any', onAny);
        resolve(satisfied);
      };
      const onAny = (payload: { runId: string }) => {
        if (idSet.has(payload.runId) && isSatisfied()) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(isSatisfied()), timeoutMs);
      this.events.on('terminal:any', onAny);
      if (isSatisfied()) finish(true);
    });
  }

  public cancel(runId: string): 'dequeued' | 'aborted' | 'not_active' {
    const idx = this.queue.findIndex((j) => j.runId === runId);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
      return 'dequeued';
    }
    const active = this.activeControllers.get(runId);
    if (active) {
      active.controller.abort();
      return 'aborted';
    }
    return 'not_active';
  }

  public wasTimedOut(runId: string): boolean {
    return this.activeControllers.get(runId)?.timedOut ?? false;
  }

  public cancelAll(): void {
    this.queue.length = 0;
    for (const active of this.activeControllers.values()) {
      active.controller.abort();
    }
  }

  private pickNextJobIndex(kind: 'model' | 'tool'): number {
    const now = Date.now();
    const eligible: Array<{ index: number; job: QueuedJob; roleKey: string }> = [];

    for (let index = 0; index < this.queue.length; index++) {
      const job = this.queue[index]!;
      if (job.kind !== kind || this.activeControllers.has(job.runId)) continue;
      const roleKey = job.roleKey?.trim() || `__unattributed_${kind}`;
      const roleActive = this.activeByRole.get(roleKey) ?? 0;
      const effectiveRoleLimit = job.roleKey ? this.roleConcurrencyOverrides.get(roleKey) ?? job.roleConcurrencyLimit : job.roleConcurrencyLimit;
      if (effectiveRoleLimit != null && roleActive >= effectiveRoleLimit) continue;
      eligible.push({ index, job, roleKey });
    }
    if (eligible.length === 0) return -1;

    // Starved work is selected without regard to priority; the role rotation
    // prevents a large backlog from one role from monopolizing the worker pool.
    const starved = eligible.filter(({ job }) => now - job.enqueuedAt >= this.cfg.maxStarvationMs);
    let candidates = starved.length > 0 ? starved : eligible;
    if (starved.length === 0) {
      const highestPriority = Math.max(...candidates.map(({ job }) => job.priority));
      candidates = candidates.filter(({ job }) => job.priority === highestPriority);
    }

    const roleKeys = Array.from(new Set(candidates.map((candidate) => candidate.roleKey)))
      .sort((a, b) => a.localeCompare(b));
    const lastRole = this.lastScheduledRole.get(kind);
    const selectedRole = roleKeys.find((roleKey) => lastRole !== undefined && roleKey.localeCompare(lastRole) > 0)
      ?? roleKeys[0]!;
    const roleCandidates = candidates.filter((candidate) => candidate.roleKey === selectedRole);

    roleCandidates.sort((a, b) => {
      if (starved.length === 0 && kind === 'model' && this.lastModelAffinity) {
        const aAffinity = a.job.affinityKey === this.lastModelAffinity ? 1 : 0;
        const bAffinity = b.job.affinityKey === this.lastModelAffinity ? 1 : 0;
        if (aAffinity !== bAffinity) return bAffinity - aAffinity;
      }
      if (a.job.enqueuedAt !== b.job.enqueuedAt) return a.job.enqueuedAt - b.job.enqueuedAt;
      if (a.job.priority !== b.job.priority) return b.job.priority - a.job.priority;
      return a.job.runId.localeCompare(b.job.runId);
    });

    this.lastScheduledRole.set(kind, selectedRole);
    return roleCandidates[0]?.index ?? -1;
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpRequested = true;
      return;
    }
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const snapshot = await this.refreshResourcePressure();
        const modelLimit = this.getEffectiveModelLimit(snapshot.pressureLevel);

        let launched = false;

        if (this.activeTool < this.cfg.activeToolWorkers) {
          const idx = this.pickNextJobIndex('tool');
          if (idx >= 0) {
            const [job] = this.queue.splice(idx, 1);
            if (job) {
              this.launch(job);
              launched = true;
            }
          }
        }

        if (this.activeModel < modelLimit) {
          const idx = this.pickNextJobIndex('model');
          if (idx >= 0) {
            const [job] = this.queue.splice(idx, 1);
            if (job) {
              this.lastModelAffinity = job.affinityKey;
              this.launch(job);
              launched = true;
            }
          }
        }

        if (!launched) break;
      }
    } finally {
      this.pumping = false;
      if (this.pumpRequested) {
        this.pumpRequested = false;
        void this.pump().catch(() => {});
      }
    }
  }

  private launch(job: QueuedJob): void {
    if (job.shouldEnqueue && !job.shouldEnqueue()) return;
    if (this.activeControllers.has(job.runId)) return;
    if (job.kind === 'model') this.activeModel += 1;
    else this.activeTool += 1;

    const controller = new AbortController();
    const roleKey = job.roleKey?.trim() || null;
    const activeEntry = {
      kind: job.kind,
      controller,
      timedOut: false,
      roleKey,
      priority: job.priority,
      roleConcurrencyLimit: job.roleConcurrencyLimit ?? null,
    };
    this.activeControllers.set(job.runId, activeEntry);
    if (roleKey) this.activeByRole.set(roleKey, (this.activeByRole.get(roleKey) ?? 0) + 1);

    const timeoutTimer = setTimeout(() => {
      activeEntry.timedOut = true;
      controller.abort();
    }, job.timeoutMs);
    timeoutTimer.unref();

    const settle = () => {
      try {
        clearTimeout(timeoutTimer);
        this.activeControllers.delete(job.runId);
        if (roleKey) {
          const remaining = Math.max(0, (this.activeByRole.get(roleKey) ?? 1) - 1);
          if (remaining === 0) this.activeByRole.delete(roleKey);
          else this.activeByRole.set(roleKey, remaining);
        }
        if (job.kind === 'model') this.activeModel = Math.max(0, this.activeModel - 1);
        else this.activeTool = Math.max(0, this.activeTool - 1);
        void this.pump().catch(() => {});
      } catch { /* scheduler cleanup is best-effort */ }
    };
    void job
      .execute(controller.signal)
      .catch(() => {
        // Error handling is owned by Dispatcher.runJob
      })
      .then(settle, settle);
  }
}
