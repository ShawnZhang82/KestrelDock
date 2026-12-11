import { randomUUID } from 'node:crypto';
import { createDefaultAdapters } from '../adapters/index.js';
import { runDeterministicTool } from '../adapters/tool-worker.js';
import { createBackendMap } from '../backends/index.js';
import { createPlatformProvider } from '../platforms/index.js';
import { loadConfig, type LoadConfigOptions, type LoadedConfig } from './config.js';
import {
  assertDataPolicyCompliance,
  PolicyViolationError,
  validateDispatchRequest,
} from './policy.js';
import { buildFrozenPrefixPrompt } from './prefix.js';
import { RoleRegistry } from './registry.js';
import { QueueBackpressureError, TaskScheduler } from './scheduler.js';
import { ResultSchemaValidator } from './schema-validator.js';
import { StateStore, type ArtifactChunk, type ListTasksFilter } from './state-store.js';
import type {
  ArtifactEntry,
  BackendHealth,
  CapabilityBinding,
  DispatchRequest,
  InferenceBackend,
  PlatformProvider,
  PreparedWorkspace,
  RoleDefinition,
  RunAuditRecord,
  TaskMetrics,
  TaskRecord,
  TaskStatus,
  WorkerAdapter,
  WorkerAdapterName,
} from './types.js';
import { TERMINAL_TASK_STATUSES } from './types.js';

export interface DispatcherOverrides {
  config?: LoadedConfig;
  registry?: RoleRegistry;
  stateStore?: StateStore;
  platform?: PlatformProvider;
  backends?: Map<string, InferenceBackend>;
  adapters?: Map<WorkerAdapterName, WorkerAdapter>;
}

export interface TaskSummaryView {
  run_id: string;
  batch_id: string | null;
  role: string;
  status: TaskStatus;
  queue_position: number | null;
  poll_after_ms: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  artifacts: ArtifactEntry[];
  metrics: TaskMetrics | null;
  audit: RunAuditRecord | null;
}

export class KestrelDockDispatcher {
  public readonly config: LoadedConfig;
  public readonly registry: RoleRegistry;
  public readonly stateStore: StateStore;
  public readonly platform: PlatformProvider;
  public readonly backends: Map<string, InferenceBackend>;
  public readonly adapters: Map<WorkerAdapterName, WorkerAdapter>;
  public readonly scheduler: TaskScheduler;
  private readonly validator: ResultSchemaValidator;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private recoveredRunIds: string[] = [];
  private closed = false;

  constructor(options: LoadConfigOptions = {}, overrides: DispatcherOverrides = {}) {
    this.config = overrides.config ?? loadConfig(options);
    this.registry =
      overrides.registry ??
      RoleRegistry.load(this.config.projectRoot, this.config.paths.rolesRegistry);
    this.stateStore =
      overrides.stateStore ??
      new StateStore(this.config.paths.sqliteDb, this.config.paths.runsDir);
    this.platform = overrides.platform ?? createPlatformProvider(this.config);
    this.backends = overrides.backends ?? createBackendMap(this.config.backends);
    this.adapters =
      overrides.adapters ??
      createDefaultAdapters(this.stateStore, {
        gracefulKillMs: this.config.dispatcher.gracefulKillTimeoutMs,
      });
    this.validator = new ResultSchemaValidator();
    this.scheduler = new TaskScheduler(
      {
        maxQueueSize: this.config.concurrency.max_queue_size,
        activeModelWorkers: this.config.concurrency.active_model_workers,
        activeToolWorkers: this.config.concurrency.active_tool_workers,
        degradeOnWarnTo: this.config.concurrency.degrade_on_warn_to,
        degradeOnCriticalTo: this.config.concurrency.degrade_on_critical_to,
        maxStarvationMs: this.config.dispatcher.maxStarvationMs,
      },
      this.platform.resources,
    );
  }

  public async init(): Promise<{ recoveredRunIds: string[] }> {
    this.recoveredRunIds = await this.stateStore.recoverOrphanedTasks(
      this.platform.workspace,
    );
    await this.scheduler.refreshResourcePressure(true);
    return { recoveredRunIds: this.recoveredRunIds };
  }

  public shutdown(): void {
    this.closed = true;
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.scheduler.cancelAll();
    this.stateStore.close();
  }

  public formatTaskView(task: TaskRecord): TaskSummaryView {
    const isTerminal = TERMINAL_TASK_STATUSES.has(task.status);
    return {
      run_id: task.runId,
      batch_id: task.batchId,
      role: task.role,
      status: task.status,
      queue_position:
        task.status === 'queued' ? this.scheduler.getQueuePosition(task.runId) : null,
      poll_after_ms: isTerminal ? null : this.config.dispatcher.pollHintMs,
      created_at: task.createdAt,
      started_at: task.startedAt,
      finished_at: task.finishedAt,
      summary: task.summary,
      result: task.resultJson
        ? (JSON.parse(task.resultJson) as Record<string, unknown>)
        : null,
      error: task.errorCode
        ? { code: task.errorCode, message: task.errorMessage ?? '' }
        : null,
      artifacts: task.artifactsJson
        ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
        : [],
      metrics: task.metricsJson
        ? (JSON.parse(task.metricsJson) as TaskMetrics)
        : null,
      audit: task.auditJson
        ? (JSON.parse(task.auditJson) as RunAuditRecord)
        : null,
    };
  }

  private resolveCapability(role: RoleDefinition): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    if (!role.capability) return {};
    const binding = this.config.capabilityBindings[role.capability];
    if (!binding) {
      throw new Error(
        `Role '${role.name}' requires capability '${role.capability}', which is not bound in profile '${this.config.profileName}'`,
      );
    }
    const backend = this.backends.get(binding.backend);
    if (!backend) {
      throw new Error(
        `Capability '${role.capability}' points to unknown backend '${binding.backend}'`,
      );
    }
    assertDataPolicyCompliance(role, backend);
    return { capability: binding, backend };
  }

  private resolveExtractor(role: RoleDefinition): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    const cap =
      this.config.capabilityBindings['general_research'] ??
      (role.capability ? this.config.capabilityBindings[role.capability] : undefined);
    if (!cap) return {};
    const backend = this.backends.get(cap.backend);
    if (!backend) return {};
    if (role.data_policy === 'local_only' && !backend.isLocal) return {};
    return { capability: cap, backend };
  }

  public async dispatchTask(rawRequest: unknown): Promise<TaskSummaryView> {
    if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      throw new PolicyViolationError('invalid_request', 'Request must be an object');
    }
    const roleName = (rawRequest as Record<string, unknown>)['role'];
    if (typeof roleName !== 'string' || !roleName.trim()) {
      throw new PolicyViolationError('invalid_request', 'Missing required "role" field');
    }

    const role = this.registry.requireEnabled(roleName.trim());
    const validated = validateDispatchRequest(rawRequest, role, {
      defaultWorkspace: this.config.projectRoot,
      maxWaitSeconds: this.config.dispatcher.maxWaitSeconds,
    });

    const adapter = this.adapters.get(role.adapter);
    if (!adapter) {
      throw new Error(
        `Role '${role.name}' references adapter '${role.adapter}', which is not implemented in this phase`,
      );
    }

    const { capability, backend } = this.resolveCapability(role);
    const runId = `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const adapterId = capability?.adapter?.id ?? 'base';
    const revKey = validated.request.inputs?.base_revision ?? 'live';
    const affinityKey = `${adapterId}:${role.name}:${revKey}`;

    this.stateStore.createTask({
      runId,
      batchId: validated.request.batch_id ?? null,
      role: role.name,
      task: validated.request.task,
      requestJson: JSON.stringify(validated.request, null, 2),
      affinityKey,
      priority: 0,
      maxRetries: role.idempotent ? role.max_retries : 0,
      timeoutSeconds: validated.effectiveTimeoutSeconds,
      sourceWorkspace: validated.workspacePath,
    });

    try {
      await this.scheduler.enqueue({
        runId,
        kind: adapter.kind,
        affinityKey,
        priority: 0,
        enqueuedAt: Date.now(),
        timeoutMs: validated.effectiveTimeoutSeconds * 1000,
        execute: async (signal) => {
          await this.executeTaskLifecycle({
            runId,
            role,
            adapter,
            request: validated.request,
            workspacePath: validated.workspacePath,
            capability,
            backend,
            timeoutMs: validated.effectiveTimeoutSeconds * 1000,
            signal,
          });
        },
      });
    } catch (err) {
      const code =
        err instanceof QueueBackpressureError ? err.code : 'enqueue_failed';
      this.stateStore.transitionStatus(runId, 'failed', {
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      this.scheduler.notifyTerminal(runId, 'failed');
      throw err;
    }

    if (validated.effectiveWaitSeconds > 0) {
      await this.scheduler.waitForTerminal(
        runId,
        () => {
          const cur = this.stateStore.getTask(runId);
          return cur !== null && TERMINAL_TASK_STATUSES.has(cur.status);
        },
        validated.effectiveWaitSeconds * 1000,
      );
    }

    const latest = this.stateStore.getTask(runId);
    if (!latest) throw new Error(`Task ${runId} disappeared`);
    return this.formatTaskView(latest);
  }

  public async dispatchBatch(
    tasks: unknown[],
    batchId?: string,
  ): Promise<{ batch_id: string; tasks: TaskSummaryView[] }> {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new PolicyViolationError('invalid_request', 'tasks must be a non-empty array');
    }
    const effectiveBatchId =
      batchId ?? `batch_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const results: TaskSummaryView[] = [];
    for (const raw of tasks) {
      const item =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>), batch_id: effectiveBatchId, wait_seconds: 0 }
          : raw;
      results.push(await this.dispatchTask(item));
    }
    return { batch_id: effectiveBatchId, tasks: results };
  }

  public async waitForTasks(
    runIds: string[],
    mode: 'any' | 'all' = 'all',
    timeoutSeconds = 25,
  ): Promise<{ completed: boolean; tasks: TaskSummaryView[] }> {
    const clampedMs =
      Math.min(Math.max(timeoutSeconds, 0), this.config.dispatcher.maxWaitSeconds) * 1000;
    const completed = await this.scheduler.waitForMultiple(
      runIds,
      mode,
      (id) => this.stateStore.getTask(id)?.status ?? null,
      clampedMs,
    );
    const tasks = runIds
      .map((id) => this.stateStore.getTask(id))
      .filter((t): t is TaskRecord => t !== null)
      .map((t) => this.formatTaskView(t));
    return { completed, tasks };
  }

  public getTask(runId: string): TaskSummaryView | null {
    const task = this.stateStore.getTask(runId);
    return task ? this.formatTaskView(task) : null;
  }

  public listTasks(filter: ListTasksFilter = {}): TaskSummaryView[] {
    return this.stateStore.listTasks(filter).map((t) => this.formatTaskView(t));
  }

  public async cancelTask(runId: string): Promise<TaskSummaryView | null> {
    const existing = this.stateStore.getTask(runId);
    if (!existing) return null;
    if (TERMINAL_TASK_STATUSES.has(existing.status)) {
      return this.formatTaskView(existing);
    }

    const pendingRetry = this.retryTimers.get(runId);
    if (pendingRetry) {
      clearTimeout(pendingRetry);
      this.retryTimers.delete(runId);
    }

    const action = this.scheduler.cancel(runId);
    if (existing.pgid && existing.pgid > 1) {
      try {
        process.kill(-existing.pgid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    if (action === 'dequeued' || action === 'not_active') {
      if (existing.worktreePath) {
        await this.platform.workspace.cleanupStaleWorktree(
          existing.worktreePath,
          existing.sourceWorkspace,
        );
      }
      this.stateStore.transitionStatus(runId, 'cancelled', {
        pid: null,
        pgid: null,
        worktreePath: null,
        errorCode: 'cancelled_by_user',
        errorMessage: 'Task cancelled before completion',
      });
      this.scheduler.notifyTerminal(runId, 'cancelled');
    } else {
      // Wait briefly for aborted execution handler to transition state cleanly
      await this.scheduler.waitForTerminal(
        runId,
        () => {
          const cur = this.stateStore.getTask(runId);
          return cur !== null && TERMINAL_TASK_STATUSES.has(cur.status);
        },
        2000,
      );
      const after = this.stateStore.getTask(runId);
      if (after && !TERMINAL_TASK_STATUSES.has(after.status)) {
        this.stateStore.transitionStatus(runId, 'cancelled', {
          pid: null,
          pgid: null,
          errorCode: 'cancelled_by_user',
          errorMessage: 'Task cancelled while running',
        });
        this.scheduler.notifyTerminal(runId, 'cancelled');
      }
    }

    const updated = this.stateStore.getTask(runId);
    return updated ? this.formatTaskView(updated) : null;
  }

  public async getArtifact(
    runId: string,
    artifactName: string,
    offset = 0,
    maxBytes?: number,
  ): Promise<ArtifactChunk> {
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new Error(`Unknown run_id: ${runId}`);
    }
    const effectiveMax = Math.min(
      Math.max(maxBytes ?? this.config.dispatcher.artifactDefaultChunkBytes, 512),
      this.config.dispatcher.artifactMaxChunkBytes,
    );
    return this.stateStore.readArtifactChunk(runId, artifactName, offset, effectiveMax);
  }

  public async getStatus(): Promise<{
    profile: string;
    platform: LoadedConfig['platform'];
    scheduler: ReturnType<TaskScheduler['getStats']>;
    taskCounts: Record<string, number>;
    backends: BackendHealth[];
    recoveredOnStartup: string[];
    roles: Array<{ name: string; enabled: boolean; adapter: string; capability: string | null }>;
  }> {
    await this.scheduler.refreshResourcePressure(true);
    const backends = await Promise.all(
      Array.from(this.backends.values()).map((b) => b.healthCheck()),
    );
    return {
      profile: this.config.profileName,
      platform: this.config.platform,
      scheduler: this.scheduler.getStats(),
      taskCounts: this.stateStore.countByStatus(),
      backends,
      recoveredOnStartup: this.recoveredRunIds,
      roles: this.registry.listAll().map((r) => ({
        name: r.name,
        enabled: r.enabled,
        adapter: r.adapter,
        capability: r.capability,
      })),
    };
  }

  private async executeTaskLifecycle(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, role, adapter, request, workspacePath, capability, backend, timeoutMs, signal } =
      params;
    const taskStart = Date.now();
    const existingTask = this.stateStore.getTask(runId);
    const createdMs = existingTask ? Date.parse(existingTask.createdAt) : taskStart;
    const queueMs = Math.max(0, taskStart - createdMs);

    let workspace: PreparedWorkspace | null = null;
    const allArtifacts: ArtifactEntry[] = [];

    try {
      // 1. PREPARING
      const prepareStart = Date.now();
      this.stateStore.transitionStatus(runId, 'preparing', {
        attempts: (existingTask?.attempts ?? 0) + 1,
      });

      const { runDir, artifactsDir } = this.stateStore.ensureRunDirs(runId);
      workspace = await this.platform.workspace.prepare({
        runId,
        sourcePath: workspacePath,
        writeAccess: role.write_access,
        baseRevision: request.inputs?.base_revision,
        workspacesDir: this.config.paths.workspacesDir,
      });

      if (workspace.worktreePath) {
        this.stateStore.updateWorktreePath(runId, workspace.worktreePath);
      }

      // Sandwich Stage 1: GATHER (pre_pipeline deterministic tools)
      const preSummaries: string[] = [];
      for (const step of role.pre_pipeline) {
        this.stateStore.appendEvent(runId, 'pre_pipeline_start', { tool: step.tool });
        const toolRes = await runDeterministicTool(step.tool, {
          workdir: workspace.workdir,
          runId,
          stateStore: this.stateStore,
          baseRevision: request.inputs?.base_revision,
          paths: request.inputs?.paths,
          toolArgs: { ...(step.args ?? {}), ...(request.inputs?.tool_args ?? {}) },
          signal,
        });
        allArtifacts.push(...toolRes.artifacts);
        preSummaries.push(toolRes.contextMarkdown);
        this.stateStore.appendEvent(runId, 'pre_pipeline_end', {
          tool: step.tool,
          ok: toolRes.ok,
        });
      }

      const prepareMs = Date.now() - prepareStart;
      const prePipelineSummaryText = preSummaries.join('\n\n');

      // Compute L1 prefix hash for audit
      const prefixPreview = buildFrozenPrefixPrompt({
        role,
        request,
        workspace,
        prePipelineSummaryText,
      });

      // 2. RUNNING (Sandwich Stage 2: REASON or TOOL)
      this.stateStore.transitionStatus(runId, 'running');
      const resultSchema = this.registry.getSchema(role.name);
      const extractor = this.resolveExtractor(role);

      const workerOutput = await adapter.execute({
        runId,
        role,
        request,
        workspace,
        runDir,
        artifactsDir,
        prePipelineArtifacts: allArtifacts,
        prePipelineSummaryText,
        backend,
        capability,
        extractorBackend: extractor.backend,
        extractorCapability: extractor.capability,
        platform: this.platform,
        structuredOutputMode: this.config.dispatcher.structuredOutputMode,
        resultSchema,
        toolCommandProfiles: this.config.toolCommandProfiles,
        timeoutMs,
        signal,
        onPid: (pid, pgid) => {
          this.stateStore.updateProcessInfo(runId, pid, pgid);
          this.stateStore.appendEvent(runId, 'worker_spawned', { pid, pgid });
        },
        onEvent: (ev) => {
          this.stateStore.appendEvent(runId, String(ev['type'] ?? 'worker_event'), ev);
        },
      });

      allArtifacts.push(...workerOutput.artifacts);

      // 3. VALIDATING (Sandwich Stage 3: VERIFY)
      const validateStart = Date.now();
      this.stateStore.transitionStatus(runId, 'validating', {
        pid: null,
        pgid: null,
      });

      const validation = await this.validator.validateOrExtract({
        roleName: role.name,
        schema: resultSchema,
        rawText: workerOutput.rawText,
        preParsed: workerOutput.structuredResult,
        extractorBackend:
          this.config.dispatcher.structuredOutputMode === 'extract_markdown'
            ? extractor.backend
            : undefined,
        extractorCapability:
          this.config.dispatcher.structuredOutputMode === 'extract_markdown'
            ? extractor.capability
            : undefined,
        signal,
      });

      const validateMs = Date.now() - validateStart;

      const audit: RunAuditRecord = {
        role: role.name,
        roleConfigHash: role.configHash,
        profileName: this.config.profileName,
        profileConfigHash: this.config.profileConfigHash,
        adapterName: role.adapter,
        capability: role.capability,
        backendName: backend?.name ?? null,
        baseModelId: capability?.model_id ?? null,
        quant: capability?.quant ?? null,
        adapterId: capability?.adapter?.id ?? null,
        adapterCheckpoint: capability?.adapter?.checkpoint ?? null,
        adapterSha256: capability?.adapter?.sha256 ?? null,
        reasoningMode: capability?.reasoning_mode ?? null,
        dataPolicy: role.data_policy,
        sandboxProfile: role.sandbox_profile,
        sandboxed: workerOutput.sandboxed,
        sandboxType: workerOutput.sandboxType,
        baseRevision: workspace.baseRevision,
        isDirty: workspace.isDirty,
        l1PrefixHash: prefixPreview.l1Hash,
      };

      const metrics: TaskMetrics = {
        ...workerOutput.metrics,
        queueMs,
        prepareMs,
        validateMs,
        totalMs: Date.now() - createdMs,
        modelCalls:
          (workerOutput.metrics.modelCalls ?? 0) + (validation.usedExtractor ? 1 : 0),
      };

      if (!validation.valid || !validation.data) {
        const errMsg = (validation.errors ?? ['Invalid structured output']).join('; ');
        const currentAttempt = this.stateStore.getTask(runId)?.attempts ?? 1;
        if (
          this.tryScheduleRetry({
            runId,
            role,
            adapter,
            request,
            workspacePath,
            capability,
            backend,
            timeoutMs,
            attempt: currentAttempt,
            errorCode: 'schema_validation_failed',
            errorMessage: errMsg,
          })
        ) {
          return;
        }
        this.stateStore.transitionStatus(runId, 'failed', {
          pid: null,
          pgid: null,
          audit,
          metrics,
          artifacts: allArtifacts,
          errorCode: 'schema_validation_failed',
          errorMessage: errMsg,
        });
        this.scheduler.notifyTerminal(runId, 'failed');
        return;
      }

      const summary =
        typeof validation.data['summary'] === 'string'
          ? validation.data['summary']
          : `Completed ${role.name} task`;

      this.stateStore.transitionStatus(runId, 'succeeded', {
        pid: null,
        pgid: null,
        summary,
        result: validation.data,
        audit,
        metrics,
        artifacts: allArtifacts,
      });
      this.scheduler.notifyTerminal(runId, 'succeeded');
    } catch (err) {
      const timedOut = this.scheduler.wasTimedOut(runId);
      const isCancelled = signal.aborted && !timedOut;
      const terminalStatus: TaskStatus = timedOut
        ? 'timed_out'
        : isCancelled
          ? 'cancelled'
          : 'failed';
      const errorCode = timedOut
        ? 'execution_timeout'
        : isCancelled
          ? 'cancelled_by_user'
          : err instanceof PolicyViolationError
            ? err.code
            : 'worker_error';
      const errorMessage = err instanceof Error ? err.message : String(err);

      const currentAttempt = this.stateStore.getTask(runId)?.attempts ?? 1;
      const isRetryableError =
        !isCancelled &&
        !(err instanceof PolicyViolationError) &&
        (errorCode === 'worker_error' || errorCode === 'execution_timeout');

      if (
        isRetryableError &&
        this.tryScheduleRetry({
          runId,
          role,
          adapter,
          request,
          workspacePath,
          capability,
          backend,
          timeoutMs,
          attempt: currentAttempt,
          errorCode,
          errorMessage,
        })
      ) {
        return;
      }

      this.stateStore.transitionStatus(runId, terminalStatus, {
        pid: null,
        pgid: null,
        artifacts: allArtifacts.length > 0 ? allArtifacts : undefined,
        errorCode,
        errorMessage,
      });
      this.scheduler.notifyTerminal(runId, terminalStatus);
    } finally {
      if (workspace && workspace.isIsolatedWorktree && role.write_access !== 'isolated_worktree') {
        await workspace.cleanup();
        this.stateStore.updateWorktreePath(runId, null);
      }
    }
  }

  private tryScheduleRetry(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    attempt: number;
    errorCode: string;
    errorMessage: string;
  }): boolean {
    if (this.closed) return false;
    if (!params.role.idempotent || params.role.max_retries <= 0) return false;
    if (params.attempt > params.role.max_retries) return false;

    const backoffMs =
      this.config.dispatcher.retryBaseDelayMs * Math.pow(2, Math.max(0, params.attempt - 1));

    this.stateStore.transitionStatus(params.runId, 'retry_wait', {
      pid: null,
      pgid: null,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
    });
    this.stateStore.appendEvent(params.runId, 'retry_scheduled', {
      attempt: params.attempt,
      maxRetries: params.role.max_retries,
      backoffMs,
      reason: params.errorCode,
    });

    const adapterId = params.capability?.adapter?.id ?? 'base';
    const revKey = params.request.inputs?.base_revision ?? 'live';
    const affinityKey = `${adapterId}:${params.role.name}:${revKey}`;

    const timer = setTimeout(() => {
      this.retryTimers.delete(params.runId);
      if (this.closed) return;
      const latest = this.stateStore.getTask(params.runId);
      if (!latest || latest.status !== 'retry_wait') return;

      this.stateStore.transitionStatus(params.runId, 'queued', {
        errorCode: null,
        errorMessage: null,
      });

      void this.scheduler
        .enqueue({
          runId: params.runId,
          kind: params.adapter.kind,
          affinityKey,
          priority: 0,
          enqueuedAt: Date.now(),
          timeoutMs: params.timeoutMs,
          execute: async (signal) => {
            await this.executeTaskLifecycle({
              runId: params.runId,
              role: params.role,
              adapter: params.adapter,
              request: params.request,
              workspacePath: params.workspacePath,
              capability: params.capability,
              backend: params.backend,
              timeoutMs: params.timeoutMs,
              signal,
            });
          },
        })
        .catch((err) => {
          const code =
            err instanceof QueueBackpressureError ? err.code : 'retry_enqueue_failed';
          this.stateStore.transitionStatus(params.runId, 'failed', {
            errorCode: code,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
          this.scheduler.notifyTerminal(params.runId, 'failed');
        });
    }, backoffMs);
    timer.unref();
    this.retryTimers.set(params.runId, timer);
    return true;
  }
}
