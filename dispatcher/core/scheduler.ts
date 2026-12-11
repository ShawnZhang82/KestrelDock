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
}

export interface SchedulerConfig {
  maxQueueSize: number;
  activeModelWorkers: number;
  activeToolWorkers: number;
  degradeOnWarnTo: number;
  degradeOnCriticalTo: number;
  maxStarvationMs: number;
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
    { kind: 'model' | 'tool'; controller: AbortController; timedOut: boolean }
  >();
  private readonly events = new EventEmitter();
  private lastModelAffinity: string | null = null;
  private activeModel = 0;
  private activeTool = 0;
  private lastSnapshot: ResourceSnapshot | null = null;
  private lastSampleAt = 0;
  private pumping = false;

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

  public getStats(): SchedulerStats {
    const level = this.lastSnapshot?.pressureLevel ?? 'normal';
    const queuedModel = this.queue.filter((j) => j.kind === 'model').length;
    const queuedTool = this.queue.length - queuedModel;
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
    };
  }

  public getQueuePosition(runId: string): number | null {
    const idx = this.queue.findIndex((j) => j.runId === runId);
    return idx >= 0 ? idx + 1 : null;
  }

  public async enqueue(job: QueuedJob): Promise<number> {
    const snapshot = await this.refreshResourcePressure();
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
    void this.pump();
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
      timer.unref();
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
      timer.unref();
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
    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let i = 0; i < this.queue.length; i++) {
      const job = this.queue[i]!;
      if (job.kind !== kind) continue;
      const waitMs = now - job.enqueuedAt;
      const starved = waitMs >= this.cfg.maxStarvationMs;
      const affinityBonus =
        kind === 'model' && this.lastModelAffinity && job.affinityKey === this.lastModelAffinity
          ? 50
          : 0;
      const score =
        (starved ? 10000 : 0) + job.priority * 100 + affinityBonus + Math.min(waitMs / 1000, 30);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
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
    }
  }

  private launch(job: QueuedJob): void {
    if (job.kind === 'model') this.activeModel += 1;
    else this.activeTool += 1;

    const controller = new AbortController();
    const activeEntry = { kind: job.kind, controller, timedOut: false };
    this.activeControllers.set(job.runId, activeEntry);

    const timeoutTimer = setTimeout(() => {
      activeEntry.timedOut = true;
      controller.abort();
    }, job.timeoutMs);
    timeoutTimer.unref();

    void job
      .execute(controller.signal)
      .catch(() => {
        // Error handling is owned by Dispatcher.runJob
      })
      .finally(() => {
        clearTimeout(timeoutTimer);
        this.activeControllers.delete(job.runId);
        if (job.kind === 'model') this.activeModel = Math.max(0, this.activeModel - 1);
        else this.activeTool = Math.max(0, this.activeTool - 1);
        void this.pump();
      });
  }
}
