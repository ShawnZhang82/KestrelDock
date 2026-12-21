import { DEFAULT_PROBE_CONFIG } from '../core/backend-store.js';
import type { ChatToolDefinition, ModelHealthSnapshot } from '../core/types.js';
import { BackendHttpError } from './openai-compat.js';
import type { ResilientBackendRouter } from './resilient-router.js';

const PROBE_DUMMY_TOOLS: ChatToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'kdk_probe_noop',
      description: 'Health check no-op tool.',
      parameters: {
        type: 'object',
        properties: {
          ping: { type: 'string' },
        },
      },
    },
  },
];

export interface ModelProbeOptions {
  checkTools?: boolean;
  timeoutMs?: number;
  force?: boolean;
}

export interface BatchProbeSummary {
  backend: string;
  probed: number;
  skipped_recent: number;
  skipped_disabled: number;
  results: ModelHealthSnapshot[];
}

/**
 * Quota-safe hybrid active/passive model prober:
 * - Never bulk-probes unconfigured vendor `/v1/models` listings on a timer.
 * - Probes only explicitly `enabled: true` models (or explicit manual targets).
 * - Automatically skips active probes when real traffic recently succeeded within `skip_if_recently_used_sec`.
 */
export class ModelProber {
  private readonly router: ResilientBackendRouter;
  private readonly lastBackendTickMs = new Map<string, number>();
  private readonly inFlightProbes = new Map<string, Promise<ModelHealthSnapshot>>();
  private backgroundTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(router: ResilientBackendRouter) {
    this.router = router;
  }

  public async probeModel(
    backendName: string,
    modelId: string,
    options: ModelProbeOptions = {},
  ): Promise<ModelHealthSnapshot> {
    const trimmedBackend = backendName.trim();
    const trimmedModel = modelId.trim();
    const cacheKey = `${trimmedBackend}::${trimmedModel}`;
    const existingInFlight = this.inFlightProbes.get(cacheKey);
    if (existingInFlight) return existingInFlight;

    const promise = this.runSingleProbe(trimmedBackend, trimmedModel, options).finally(() => {
      if (this.inFlightProbes.get(cacheKey) === promise) {
        this.inFlightProbes.delete(cacheKey);
      }
    });
    this.inFlightProbes.set(cacheKey, promise);
    return promise;
  }

  private async runSingleProbe(
    backendName: string,
    modelId: string,
    options: ModelProbeOptions,
  ): Promise<ModelHealthSnapshot> {
    const cfg = this.router.getBackendConfig(backendName);
    const backendInst = this.router.getBackendInstance(backendName);
    if (!cfg || !backendInst) {
      return {
        backend: backendName,
        model_id: modelId,
        enabled: false,
        status: 'unavailable',
        latency_ms: null,
        supports_tools: null,
        last_checked_at: new Date().toISOString(),
        last_success_at: null,
        consecutive_failures: 1,
        cooldown_until: null,
        circuit_state: 'open',
        error: `Unknown backend '${backendName}'`,
      };
    }

    if (this.router.isModelExplicitlyDisabled(backendName, modelId)) {
      const snap = this.router
        .getModelHealthSnapshots(backendName)
        .find((m) => m.model_id === modelId);
      return (
        snap ?? {
          backend: backendName,
          model_id: modelId,
          enabled: false,
          status: 'disabled',
          latency_ms: null,
          supports_tools: null,
          last_checked_at: null,
          last_success_at: null,
          consecutive_failures: 0,
          cooldown_until: null,
          circuit_state: 'open',
          error: null,
        }
      );
    }

    const probeCfg = cfg.probe ?? DEFAULT_PROBE_CONFIG;
    if (!options.force && this.router.shouldSkipActiveProbe(backendName, modelId, probeCfg.skip_if_recently_used_sec)) {
      const snap = this.router
        .getModelHealthSnapshots(backendName)
        .find((m) => m.model_id === modelId);
      if (snap) return snap;
    }

    const keys = this.router.selectOrderedKeys(backendName);
    if (keys.length === 0) {
      const err = new BackendHttpError({
        backendName,
        kind: 'auth_error',
        message: `Backend '${backendName}' has no enabled API keys`,
      });
      this.router.recordFailure(backendName, null, modelId, err);
      return this.router
        .getModelHealthSnapshots(backendName)
        .find((m) => m.model_id === modelId)!;
    }

    const timeoutMs = options.timeoutMs ?? probeCfg.timeout_ms ?? DEFAULT_PROBE_CONFIG.timeout_ms;
    const checkTools = options.checkTools ?? probeCfg.check_tool_calling ?? true;
    const prevSnapshot = this.router
      .getModelHealthSnapshots(backendName)
      .find((m) => m.model_id === modelId);

    for (const key of keys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = Date.now();
      try {
        await backendInst.chatCompletion(
          {
            model: modelId,
            messages: [{ role: 'user', content: 'Reply with OK' }],
            maxTokens: 8,
            temperature: 0,
            reasoningMode: 'off',
            apiKeyOverride: key.api_key,
            compatOverride: cfg.compat,
          },
          controller.signal,
        );
        const latencyMs = Date.now() - started;
        clearTimeout(timer);

        let supportsTools: boolean | null | undefined = prevSnapshot?.supports_tools;
        if (checkTools && (options.force || supportsTools === null || supportsTools === undefined)) {
          supportsTools = await this.probeToolSupport(
            backendInst,
            modelId,
            key.api_key,
            cfg.compat,
            timeoutMs,
          );
        }

        this.router.recordSuccess(backendName, key.id, modelId, latencyMs, {
          supportsTools,
          fromProbe: true,
        });
        return this.router
          .getModelHealthSnapshots(backendName)
          .find((m) => m.model_id === modelId)!;
      } catch (err) {
        clearTimeout(timer);
        const classified =
          err instanceof BackendHttpError
            ? err
            : new BackendHttpError({
                backendName,
                kind: controller.signal.aborted ? 'timeout' : 'network_error',
                message: controller.signal.aborted
                  ? `Model probe timed out after ${timeoutMs}ms`
                  : (err instanceof Error ? err.message : String(err)),
              });
        this.router.recordFailure(backendName, key.id, modelId, classified);
        if (!classified.shouldCooldownKey) {
          break; // Model/server error does not benefit from trying another key
        }
      }
    }

    return this.router
      .getModelHealthSnapshots(backendName)
      .find((m) => m.model_id === modelId)!;
  }

  private async probeToolSupport(
    backendInst: NonNullable<ReturnType<ResilientBackendRouter['getBackendInstance']>>,
    modelId: string,
    apiKey: string,
    compat: NonNullable<ReturnType<ResilientBackendRouter['getBackendConfig']>>['compat'],
    timeoutMs: number,
  ): Promise<boolean | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await backendInst.chatCompletion(
        {
          model: modelId,
          messages: [{ role: 'user', content: 'Reply with OK without calling any tool.' }],
          tools: PROBE_DUMMY_TOOLS,
          toolChoice: 'auto',
          maxTokens: 8,
          temperature: 0,
          reasoningMode: 'off',
          apiKeyOverride: apiKey,
          compatOverride: compat,
        },
        controller.signal,
      );
      return true;
    } catch (err) {
      if (err instanceof BackendHttpError && (err.statusCode === 400 || err.statusCode === 422)) {
        const lower = err.message.toLowerCase();
        if (lower.includes('tool') || lower.includes('function') || lower.includes('unsupported') || lower.includes('not support')) {
          return false;
        }
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async probeBackendModels(
    backendName: string,
    options: { modelIds?: string[]; force?: boolean; checkTools?: boolean; concurrency?: number } = {},
  ): Promise<BatchProbeSummary> {
    const cfg = this.router.getBackendConfig(backendName);
    if (!cfg) {
      throw new Error(`Unknown backend '${backendName}'`);
    }
    const probeCfg = cfg.probe ?? DEFAULT_PROBE_CONFIG;

    let targets: string[];
    let skippedDisabled = 0;
    if (Array.isArray(options.modelIds) && options.modelIds.length > 0) {
      targets = Array.from(new Set(options.modelIds.map((m) => m.trim()).filter(Boolean)));
    } else {
      const configuredModels = cfg.models ?? [];
      const enabledConfigured = configuredModels.filter((m) => m.enabled !== false).map((m) => m.id);
      skippedDisabled = configuredModels.length - enabledConfigured.length;
      if (enabledConfigured.length > 0) {
        targets = enabledConfigured;
      } else {
        // Fallback: probe models explicitly bound to capabilities for this backend
        targets = this.router
          .getModelHealthSnapshots(backendName)
          .filter((m) => m.enabled)
          .map((m) => m.model_id);
      }
    }

    const toProbe: string[] = [];
    let skippedRecent = 0;
    const results: ModelHealthSnapshot[] = [];

    for (const modelId of targets) {
      if (this.router.isModelExplicitlyDisabled(backendName, modelId)) {
        skippedDisabled += 1;
        continue;
      }
      if (!options.force && this.router.shouldSkipActiveProbe(backendName, modelId, probeCfg.skip_if_recently_used_sec)) {
        skippedRecent += 1;
        const snap = this.router
          .getModelHealthSnapshots(backendName)
          .find((m) => m.model_id === modelId);
        if (snap) results.push(snap);
        continue;
      }
      toProbe.push(modelId);
    }

    const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, toProbe.length || 1));
    let cursor = 0;
    const runWorker = async () => {
      while (cursor < toProbe.length && !this.stopped) {
        const modelId = toProbe[cursor++]!;
        const snap = await this.probeModel(backendName, modelId, {
          force: options.force,
          checkTools: options.checkTools,
        });
        results.push(snap);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

    return {
      backend: backendName,
      probed: toProbe.length,
      skipped_recent: skippedRecent,
      skipped_disabled: skippedDisabled,
      results,
    };
  }

  public startBackgroundLoop(tickMs = 30_000): void {
    if (this.backgroundTimer) return;
    this.stopped = false;
    this.backgroundTimer = setInterval(() => {
      void this.runScheduledTick();
    }, tickMs);
    this.backgroundTimer.unref();
  }

  public stop(): void {
    this.stopped = true;
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
  }

  private async runScheduledTick(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    for (const backendName of this.router.listBackendNames()) {
      const cfg = this.router.getBackendConfig(backendName);
      if (!cfg?.probe?.enabled) continue;
      const intervalMs = Math.max(30_000, cfg.probe.interval_seconds * 1000);
      const lastTick = this.lastBackendTickMs.get(backendName) ?? 0;
      if (now - lastTick < intervalMs) continue;
      this.lastBackendTickMs.set(backendName, now);
      try {
        await this.probeBackendModels(backendName, { force: false, concurrency: 1 });
      } catch {
        // Background probes must never throw unhandled rejections
      }
    }
  }
}
