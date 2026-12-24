import { randomBytes } from 'node:crypto';
import { DEFAULT_PROBE_CONFIG } from '../core/backend-store.js';
import type { ChatCompletionResponse, ChatToolDefinition, ModelHealthSnapshot } from '../core/types.js';
import { BackendHttpError } from './openai-compat.js';
import type { ResilientBackendRouter } from './resilient-router.js';

export interface InferenceProbeValidationResult {
  ok: boolean;
  reason_code:
    | 'nonce_verified'
    | 'ok_verified'
    | 'empty_inference_output'
    | 'thinking_only_truncated_output'
    | 'html_error_response'
    | 'probe_nonce_mismatch'
    | 'probe_verification_mismatch';
  detail?: string;
}

const HTML_ERROR_RE = /<!doctype\s+html|<html\b|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout/i;
const ANY_KDK_NONCE_RE = /\bkdk_[0-9a-f]{4,8}\b/gi;
const NEGATIVE_OK_RE = /\b(not\s+ok|error|failed|unauthorized|forbidden|rate\s*limit)\b/i;

/**
 * P29.3 Strict inference output validator for ModelProber:
 * rejects empty replies, `<think>`-only truncations, HTML gateway errors,
 * and stale/mismatched nonces rather than trusting HTTP 200 blindly.
 */
export function validateInferenceProbeResponse(
  response: Pick<ChatCompletionResponse, 'content' | 'reasoningContent'>,
  expectedNonce: string,
  options: { requireNonce?: boolean } = {},
): InferenceProbeValidationResult {
  const rawContent = typeof response.content === 'string' ? response.content : '';
  const strippedThink = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/gi, '').trim();
  if (!strippedThink) {
    if (rawContent.trim().length > 0 || (typeof response.reasoningContent === 'string' && response.reasoningContent.trim().length > 0)) {
      return {
        ok: false,
        reason_code: 'thinking_only_truncated_output',
        detail: 'Model exhausted output tokens inside reasoning/think block with empty visible content',
      };
    }
    return {
      ok: false,
      reason_code: 'empty_inference_output',
      detail: 'Model returned empty inference content',
    };
  }
  if (HTML_ERROR_RE.test(strippedThink)) {
    return {
      ok: false,
      reason_code: 'html_error_response',
      detail: 'Model endpoint returned an HTML/gateway error payload inside chat content',
    };
  }
  if (strippedThink.includes(expectedNonce)) {
    return { ok: true, reason_code: 'nonce_verified' };
  }
  // If the model emitted any kdk_<hex> token that does NOT match our fresh nonce,
  // reject it as a cached/hallucinated/stale reply.
  const seenNonces = strippedThink.match(ANY_KDK_NONCE_RE);
  if (seenNonces && seenNonces.length > 0) {
    return {
      ok: false,
      reason_code: 'probe_nonce_mismatch',
      detail: `Expected nonce '${expectedNonce}' but received '${seenNonces[0]}'`,
    };
  }
  if (!options.requireNonce && /\bok\b/i.test(strippedThink) && !NEGATIVE_OK_RE.test(strippedThink)) {
    return { ok: true, reason_code: 'ok_verified' };
  }
  return {
    ok: false,
    reason_code: 'probe_verification_mismatch',
    detail: `Response did not contain expected verification nonce '${expectedNonce}'`,
  };
}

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
  /** P29.3: Require exact dynamic nonce match (disallowing plain "OK" fallback). */
  requireNonce?: boolean;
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
      const nonce = `kdk_${randomBytes(2).toString('hex')}`;
      try {
        const probeResponse = await backendInst.chatCompletion(
          {
            model: modelId,
            messages: [{ role: 'user', content: `Reply with OK and exact token ${nonce}` }],
            maxTokens: 48,
            temperature: 0,
            reasoningMode: 'off',
            apiKeyOverride: key.api_key,
            compatOverride: cfg.compat,
          },
          controller.signal,
        );
        const latencyMs = Date.now() - started;
        clearTimeout(timer);

        const validation = validateInferenceProbeResponse(probeResponse, nonce, {
          requireNonce: options.requireNonce,
        });
        if (!validation.ok) {
          throw new BackendHttpError({
            backendName,
            kind: 'model_unavailable',
            message: `Inference probe result verification failed (${validation.reason_code}): ${validation.detail ?? 'invalid output'}`,
          });
        }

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
          verified: true,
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
