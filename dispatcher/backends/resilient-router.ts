import { redactSensitiveText } from '../core/secret-hygiene.js';
import type {
  BackendApiKeyEntry,
  BackendCapabilities,
  BackendConfig,
  BackendFailoverEvent,
  BackendHealth,
  CapabilityBinding,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  DataPolicy,
  InferenceBackend,
  KeyHealthSnapshot,
  ModelHealthSnapshot,
  ModelProbeStatus,
  ReasoningMode,
} from '../core/types.js';
import { BackendHttpError, type BackendFailureKind } from './openai-compat.js';

const RATE_LIMIT_BASE_COOLDOWN_MS = 30_000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 300_000;
const AUTH_ERROR_COOLDOWN_MS = 30 * 60_000;
const MODEL_ERROR_BASE_COOLDOWN_MS = 15_000;
const MODEL_ERROR_MAX_COOLDOWN_MS = 180_000;

interface KeyRuntimeState {
  status: 'healthy' | 'cooldown' | 'auth_failed';
  cooldownUntilMs: number;
  consecutiveFailures: number;
  lastUsedAt: string | null;
  lastError: string | null;
}

interface ModelRuntimeState {
  status: ModelProbeStatus;
  latencyMs: number | null;
  supportsTools: boolean | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessAtMs: number;
  verifiedAt: string | null;
  verifiedAtMs: number;
  verificationSource: 'active_probe' | 'passive_traffic' | 'none';
  verificationState: 'verified' | 'unverified' | 'failed';
  consecutiveFailures: number;
  cooldownUntilMs: number;
  lastError: string | null;
}

export interface RoutedModelCandidate {
  backend: string;
  model_id: string;
  reasoning_mode: ReasoningMode;
  thinking_budget?: number;
  max_context_tokens: number;
  max_output_tokens: number;
  is_primary: boolean;
}

export interface ResilientRouterCallResult {
  response: ChatCompletionResponse;
  resolvedBackend: string;
  resolvedModel: string;
  resolvedKeyId: string;
  failovers: BackendFailoverEvent[];
}

function keyStateKey(backend: string, keyId: string): string {
  return `${backend}::${keyId}`;
}

function modelStateKey(backend: string, modelId: string): string {
  return `${backend}::${modelId}`;
}

function sanitizeMessagesForProviderSwitch(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    const clean: ChatMessage = {
      role: msg.role,
      content: msg.content,
      ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
      ...(msg.name ? { name: msg.name } : {}),
    };
    return clean;
  });
}

function classifyGenericError(err: unknown, backendName: string): BackendHttpError {
  if (err instanceof BackendHttpError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (/429|rate.?limit|too many requests/.test(lower)) {
    return new BackendHttpError({ backendName, statusCode: 429, kind: 'rate_limited', message: msg });
  }
  if (/402|insufficient.?quota|billing|credit/.test(lower)) {
    return new BackendHttpError({ backendName, statusCode: 402, kind: 'quota_exhausted', message: msg });
  }
  if (/401|403|invalid.?api.?key|unauthorized|forbidden/.test(lower)) {
    return new BackendHttpError({ backendName, statusCode: 401, kind: 'auth_error', message: msg });
  }
  if (/timeout|timed out|aborted/.test(lower)) {
    return new BackendHttpError({ backendName, kind: 'timeout', message: msg });
  }
  if (/econnrefused|enotfound|fetch failed|network|socket|econnreset/.test(lower)) {
    return new BackendHttpError({ backendName, kind: 'network_error', message: msg });
  }
  if (/500|502|503|504|overloaded|service unavailable/.test(lower)) {
    return new BackendHttpError({ backendName, statusCode: 503, kind: 'server_error', message: msg });
  }
  return new BackendHttpError({ backendName, kind: 'bad_request', message: msg });
}

function failureKindToProbeStatus(kind: BackendFailureKind): ModelProbeStatus {
  switch (kind) {
    case 'rate_limited':
      return 'rate_limited';
    case 'auth_error':
      return 'auth_error';
    case 'quota_exhausted':
      return 'quota_exhausted';
    case 'timeout':
      return 'timeout';
    default:
      return 'unavailable';
  }
}

export interface ResilientBackendRouterOptions {
  nowFn?: () => number;
}

/**
 * Two-tier resilient inference router:
 * - Level 1: Per-backend multi-API-key pool (round_robin / failover) with per-key cooldowns.
 * - Level 2: Per-capability ordered model fallback chains with circuit breakers and strict data_policy filtering.
 */
export class ResilientBackendRouter {
  private backends = new Map<string, InferenceBackend>();
  private backendConfigs = new Map<string, BackendConfig>();
  private capabilityBindings: Record<string, CapabilityBinding> = {};
  private readonly keyStates = new Map<string, KeyRuntimeState>();
  private readonly modelStates = new Map<string, ModelRuntimeState>();
  private readonly rrCursors = new Map<string, number>();
  private readonly nowFn: () => number;

  constructor(options: ResilientBackendRouterOptions = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public syncConfiguration(params: {
    backends: Map<string, InferenceBackend>;
    backendConfigs: Record<string, BackendConfig>;
    capabilityBindings: Record<string, CapabilityBinding>;
  }): void {
    this.backends = new Map(params.backends);
    this.backendConfigs = new Map(Object.entries(params.backendConfigs));
    this.capabilityBindings = { ...params.capabilityBindings };

    // Seed supports_tools metadata from persisted backend model catalog when present
    for (const [bName, cfg] of this.backendConfigs.entries()) {
      for (const m of cfg.models ?? []) {
        const mk = modelStateKey(bName, m.id);
        const existing = this.modelStates.get(mk);
        if (!existing && typeof m.supports_tools === 'boolean') {
          this.modelStates.set(mk, {
            status: m.enabled === false ? 'disabled' : 'untested',
            latencyMs: null,
            supportsTools: m.supports_tools,
            lastCheckedAt: null,
            lastSuccessAt: null,
            lastSuccessAtMs: 0,
            verifiedAt: null,
            verifiedAtMs: 0,
            verificationSource: 'none',
            verificationState: m.enabled === false ? 'failed' : 'unverified',
            consecutiveFailures: 0,
            cooldownUntilMs: 0,
            lastError: null,
          });
        }
      }
    }
  }

  public getBackendConfig(backendName: string): BackendConfig | undefined {
    return this.backendConfigs.get(backendName);
  }

  public getBackendInstance(backendName: string): InferenceBackend | undefined {
    return this.backends.get(backendName);
  }

  public listBackendNames(): string[] {
    return Array.from(this.backendConfigs.keys());
  }

  public isModelExplicitlyDisabled(backendName: string, modelId: string): boolean {
    const cfg = this.backendConfigs.get(backendName);
    if (!cfg?.models || cfg.models.length === 0) return false;
    const entry = cfg.models.find((m) => m.id === modelId);
    return entry ? entry.enabled === false : false;
  }

  public getEffectiveKeys(backendName: string): BackendApiKeyEntry[] {
    const cfg = this.backendConfigs.get(backendName);
    if (!cfg) return [];
    if (Array.isArray(cfg.api_keys) && cfg.api_keys.length > 0) {
      return cfg.api_keys;
    }
    return [
      {
        id: 'default',
        label: 'default',
        api_key: cfg.api_key ?? '',
        ...(cfg.api_key_env ? { api_key_env: cfg.api_key_env } : {}),
        enabled: true,
      },
    ];
  }

  public selectOrderedKeys(backendName: string): BackendApiKeyEntry[] {
    const now = this.nowFn();
    const cfg = this.backendConfigs.get(backendName);
    const allKeys = this.getEffectiveKeys(backendName).filter((k) => k.enabled !== false);
    if (allKeys.length === 0) return [];

    // For remote backends requiring auth, prefer keys that actually have a non-empty secret if any do
    const nonEmpty = allKeys.filter((k) => k.api_key.trim().length > 0);
    const pool = nonEmpty.length > 0 ? nonEmpty : allKeys;

    const ready: BackendApiKeyEntry[] = [];
    const cooling: Array<{ entry: BackendApiKeyEntry; until: number }> = [];
    for (const k of pool) {
      const st = this.keyStates.get(keyStateKey(backendName, k.id));
      if (st && st.cooldownUntilMs > now) {
        cooling.push({ entry: k, until: st.cooldownUntilMs });
      } else {
        ready.push(k);
      }
    }

    const strategy = cfg?.key_strategy ?? 'round_robin';
    let orderedReady = ready;
    if (strategy === 'round_robin' && ready.length > 1) {
      const cursor = this.rrCursors.get(backendName) ?? 0;
      const start = cursor % ready.length;
      this.rrCursors.set(backendName, (start + 1) % ready.length);
      orderedReady = [...ready.slice(start), ...ready.slice(0, start)];
    }

    // Never auto-retry keys currently in auth_failed cooldown unless no other key exists at all
    const retryableCooling = cooling
      .filter(({ entry }) => this.keyStates.get(keyStateKey(backendName, entry.id))?.status !== 'auth_failed')
      .sort((a, b) => a.until - b.until)
      .map((x) => x.entry);

    return orderedReady.length > 0 ? orderedReady : retryableCooling;
  }

  public resolveCandidatesForCapability(
    capabilityName: string,
    options: {
      dataPolicy: DataPolicy;
      networkScope?: 'local_only' | 'any';
      requireTools?: boolean;
    },
  ): RoutedModelCandidate[] {
    const binding = this.capabilityBindings[capabilityName];
    if (!binding) return [];

    const rawList: RoutedModelCandidate[] = [
      {
        backend: binding.backend,
        model_id: binding.model_id,
        reasoning_mode: binding.reasoning_mode,
        thinking_budget: binding.thinking_budget,
        max_context_tokens: binding.max_context_tokens,
        max_output_tokens: binding.max_output_tokens,
        is_primary: true,
      },
      ...(binding.fallbacks ?? []).map((fb) => ({
        backend: fb.backend,
        model_id: fb.model_id,
        reasoning_mode: fb.reasoning_mode ?? binding.reasoning_mode,
        thinking_budget: fb.thinking_budget ?? binding.thinking_budget,
        max_context_tokens: fb.max_context_tokens ?? binding.max_context_tokens,
        max_output_tokens: fb.max_output_tokens ?? binding.max_output_tokens,
        is_primary: false,
      })),
    ];

    const mustBeLocal = options.dataPolicy === 'local_only' || options.networkScope === 'local_only';
    const seen = new Set<string>();
    const filtered: RoutedModelCandidate[] = [];

    for (const cand of rawList) {
      const dedupeKey = modelStateKey(cand.backend, cand.model_id);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const backendInst = this.backends.get(cand.backend);
      if (!backendInst) continue;
      if (mustBeLocal && !backendInst.isLocal) continue;
      if (this.isModelExplicitlyDisabled(cand.backend, cand.model_id)) continue;

      const enabledKeys = this.getEffectiveKeys(cand.backend).filter((k) => k.enabled !== false);
      if (enabledKeys.length === 0) continue;

      filtered.push(cand);
    }

    if (options.requireTools && filtered.length > 1) {
      const toolCapable = filtered.filter(
        (c) => this.modelStates.get(modelStateKey(c.backend, c.model_id))?.supportsTools !== false,
      );
      if (toolCapable.length > 0) {
        const rest = filtered.filter(
          (c) => this.modelStates.get(modelStateKey(c.backend, c.model_id))?.supportsTools === false,
        );
        return [...toolCapable, ...rest];
      }
    }

    return filtered;
  }

  public recordSuccess(
    backendName: string,
    keyId: string,
    modelId: string,
    latencyMs: number,
    options: { supportsTools?: boolean | null; fromProbe?: boolean; verified?: boolean } = {},
  ): void {
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();

    this.keyStates.set(keyStateKey(backendName, keyId), {
      status: 'healthy',
      cooldownUntilMs: 0,
      consecutiveFailures: 0,
      lastUsedAt: nowIso,
      lastError: null,
    });

    const mk = modelStateKey(backendName, modelId);
    const prev = this.modelStates.get(mk);
    const isVerified = options.verified !== false;
    const verificationSource: 'active_probe' | 'passive_traffic' | 'none' = isVerified
      ? (options.fromProbe ? 'active_probe' : 'passive_traffic')
      : (prev?.verificationSource ?? 'none');
    this.modelStates.set(mk, {
      status: 'healthy',
      latencyMs: Math.max(0, Math.round(latencyMs)),
      supportsTools:
        options.supportsTools !== undefined
          ? options.supportsTools
          : (prev?.supportsTools ?? null),
      lastCheckedAt: nowIso,
      lastSuccessAt: options.fromProbe ? (prev?.lastSuccessAt ?? nowIso) : nowIso,
      lastSuccessAtMs: options.fromProbe ? (prev?.lastSuccessAtMs ?? now) : now,
      verifiedAt: isVerified ? nowIso : (prev?.verifiedAt ?? null),
      verifiedAtMs: isVerified ? now : (prev?.verifiedAtMs ?? 0),
      verificationSource,
      verificationState: isVerified ? 'verified' : (prev?.verificationState ?? 'unverified'),
      consecutiveFailures: 0,
      cooldownUntilMs: 0,
      lastError: null,
    });
  }

  public recordFailure(
    backendName: string,
    keyId: string | null,
    modelId: string,
    err: BackendHttpError,
  ): void {
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    const safeErr = redactSensitiveText(err.message).slice(0, 300);

    if (keyId && err.shouldCooldownKey) {
      const kk = keyStateKey(backendName, keyId);
      const prev = this.keyStates.get(kk);
      const failures = (prev?.consecutiveFailures ?? 0) + 1;
      const isAuthOrQuota = err.kind === 'auth_error' || err.kind === 'quota_exhausted';
      const cooldownMs = isAuthOrQuota
        ? AUTH_ERROR_COOLDOWN_MS
        : err.retryAfterMs ?? Math.min(RATE_LIMIT_MAX_COOLDOWN_MS, RATE_LIMIT_BASE_COOLDOWN_MS * (2 ** Math.min(4, failures - 1)));
      this.keyStates.set(kk, {
        status: isAuthOrQuota ? 'auth_failed' : 'cooldown',
        cooldownUntilMs: now + cooldownMs,
        consecutiveFailures: failures,
        lastUsedAt: nowIso,
        lastError: safeErr,
      });
    }

    const mk = modelStateKey(backendName, modelId);
    const prevModel = this.modelStates.get(mk);
    const modelFailures = (prevModel?.consecutiveFailures ?? 0) + 1;
    let modelCooldownMs = prevModel?.cooldownUntilMs && prevModel.cooldownUntilMs > now
      ? prevModel.cooldownUntilMs - now
      : 0;
    if (err.shouldCooldownModel) {
      modelCooldownMs = Math.min(
        MODEL_ERROR_MAX_COOLDOWN_MS,
        MODEL_ERROR_BASE_COOLDOWN_MS * (2 ** Math.min(4, modelFailures - 1)),
      );
    } else if (err.shouldCooldownKey) {
      // Only cool down the model if every enabled key on this backend is now in cooldown
      const anyKeyReady = this.selectOrderedKeys(backendName).some((k) => {
        const st = this.keyStates.get(keyStateKey(backendName, k.id));
        return !st || st.cooldownUntilMs <= now;
      });
      if (!anyKeyReady) {
        modelCooldownMs = Math.min(
          RATE_LIMIT_MAX_COOLDOWN_MS,
          err.retryAfterMs ?? RATE_LIMIT_BASE_COOLDOWN_MS,
        );
      }
    }

    this.modelStates.set(mk, {
      status: failureKindToProbeStatus(err.kind),
      latencyMs: prevModel?.latencyMs ?? null,
      supportsTools: prevModel?.supportsTools ?? null,
      lastCheckedAt: nowIso,
      lastSuccessAt: prevModel?.lastSuccessAt ?? null,
      lastSuccessAtMs: prevModel?.lastSuccessAtMs ?? 0,
      verifiedAt: prevModel?.verifiedAt ?? null,
      verifiedAtMs: prevModel?.verifiedAtMs ?? 0,
      verificationSource: prevModel?.verificationSource ?? 'none',
      verificationState: 'failed',
      consecutiveFailures: modelFailures,
      cooldownUntilMs: modelCooldownMs > 0 ? now + modelCooldownMs : 0,
      lastError: safeErr,
    });
  }

  public shouldSkipActiveProbe(backendName: string, modelId: string, skipIfRecentlyUsedSec: number): boolean {
    if (skipIfRecentlyUsedSec <= 0) return false;
    const st = this.modelStates.get(modelStateKey(backendName, modelId));
    if (!st || st.status !== 'healthy' || st.lastSuccessAtMs <= 0) return false;
    return this.nowFn() - st.lastSuccessAtMs < skipIfRecentlyUsedSec * 1000;
  }

  public getKeyHealthSnapshots(backendFilter?: string): KeyHealthSnapshot[] {
    const now = this.nowFn();
    const out: KeyHealthSnapshot[] = [];
    for (const [bName] of this.backendConfigs.entries()) {
      if (backendFilter && bName !== backendFilter) continue;
      for (const k of this.getEffectiveKeys(bName)) {
        const st = this.keyStates.get(keyStateKey(bName, k.id));
        const inCooldown = Boolean(st && st.cooldownUntilMs > now);
        const status: KeyHealthSnapshot['status'] =
          k.enabled === false
            ? 'disabled'
            : inCooldown
              ? (st!.status === 'auth_failed' ? 'auth_failed' : 'cooldown')
              : 'healthy';
        out.push({
          backend: bName,
          key_id: k.id,
          label: k.label || k.id,
          enabled: k.enabled !== false,
          status,
          cooldown_until: inCooldown ? new Date(st!.cooldownUntilMs).toISOString() : null,
          consecutive_failures: st?.consecutiveFailures ?? 0,
          last_used_at: st?.lastUsedAt ?? null,
          last_error: st?.lastError ?? null,
        });
      }
    }
    return out;
  }

  public getModelHealthSnapshots(backendFilter?: string): ModelHealthSnapshot[] {
    const now = this.nowFn();
    const seen = new Set<string>();
    const out: ModelHealthSnapshot[] = [];

    const emitModel = (bName: string, modelId: string, enabled: boolean, configuredTools?: boolean) => {
      const mk = modelStateKey(bName, modelId);
      if (seen.has(mk)) return;
      seen.add(mk);
      const st = this.modelStates.get(mk);
      const inCooldown = Boolean(st && st.cooldownUntilMs > now);
      const circuitState: 'closed' | 'open' | 'half_open' = !enabled
        ? 'open'
        : inCooldown
          ? 'open'
          : st && st.consecutiveFailures > 0
            ? 'half_open'
            : 'closed';
      out.push({
        backend: bName,
        model_id: modelId,
        enabled,
        status: !enabled ? 'disabled' : (st?.status ?? 'untested'),
        latency_ms: st?.latencyMs ?? null,
        supports_tools: st?.supportsTools ?? (typeof configuredTools === 'boolean' ? configuredTools : null),
        last_checked_at: st?.lastCheckedAt ?? null,
        last_success_at: st?.lastSuccessAt ?? null,
        consecutive_failures: st?.consecutiveFailures ?? 0,
        cooldown_until: inCooldown ? new Date(st!.cooldownUntilMs).toISOString() : null,
        circuit_state: circuitState,
        error: st?.lastError ?? null,
        verified_at: st?.verifiedAt ?? null,
        verification_source: st?.verificationSource ?? 'none',
        verification_state: !enabled ? 'failed' : (st?.verificationState ?? 'unverified'),
      });
    };

    // 1. Models explicitly listed in backend.models[]
    for (const [bName, cfg] of this.backendConfigs.entries()) {
      if (backendFilter && bName !== backendFilter) continue;
      for (const m of cfg.models ?? []) {
        emitModel(bName, m.id, m.enabled !== false, m.supports_tools);
      }
    }
    // 2. Models bound in capability_bindings (primary + fallbacks)
    for (const binding of Object.values(this.capabilityBindings)) {
      if (!backendFilter || binding.backend === backendFilter) {
        emitModel(binding.backend, binding.model_id, !this.isModelExplicitlyDisabled(binding.backend, binding.model_id));
      }
      for (const fb of binding.fallbacks ?? []) {
        if (!backendFilter || fb.backend === backendFilter) {
          emitModel(fb.backend, fb.model_id, !this.isModelExplicitlyDisabled(fb.backend, fb.model_id));
        }
      }
    }
    // 3. Any additional probed models in runtime state
    for (const [mk] of this.modelStates.entries()) {
      const sep = mk.indexOf('::');
      if (sep <= 0) continue;
      const bName = mk.slice(0, sep);
      const mId = mk.slice(sep + 2);
      if (backendFilter && bName !== backendFilter) continue;
      emitModel(bName, mId, !this.isModelExplicitlyDisabled(bName, mId));
    }

    return out;
  }

  public isCapabilityPoolReady(capabilityName: string, dataPolicy: DataPolicy): boolean {
    const now = this.nowFn();
    const candidates = this.resolveCandidatesForCapability(capabilityName, { dataPolicy });
    if (candidates.length === 0) return false;
    return candidates.some((cand) => {
      const ms = this.modelStates.get(modelStateKey(cand.backend, cand.model_id));
      if (ms && ms.cooldownUntilMs > now) return false;
      const keys = this.selectOrderedKeys(cand.backend);
      return keys.some((k) => {
        const ks = this.keyStates.get(keyStateKey(cand.backend, k.id));
        return !ks || ks.cooldownUntilMs <= now;
      });
    });
  }

  public async chatCompletionWithFailover(params: {
    capabilityName: string;
    dataPolicy: DataPolicy;
    networkScope?: 'local_only' | 'any';
    request: ChatCompletionRequest;
    signal?: AbortSignal;
    onFailover?: (event: BackendFailoverEvent) => void;
  }): Promise<ResilientRouterCallResult> {
    const now = this.nowFn();
    const candidates = this.resolveCandidatesForCapability(params.capabilityName, {
      dataPolicy: params.dataPolicy,
      networkScope: params.networkScope,
      requireTools: Boolean(params.request.tools && params.request.tools.length > 0),
    });

    if (candidates.length === 0) {
      throw new BackendHttpError({
        backendName: params.capabilityName,
        kind: 'model_unavailable',
        message: `No eligible enabled model candidates available for capability '${params.capabilityName}' under data_policy='${params.dataPolicy}'`,
      });
    }

    // Partition candidates into ready (closed / half_open) vs cooling down (open)
    const readyCandidates: RoutedModelCandidate[] = [];
    const coolingCandidates: Array<{ cand: RoutedModelCandidate; until: number }> = [];
    for (const cand of candidates) {
      const st = this.modelStates.get(modelStateKey(cand.backend, cand.model_id));
      if (st && st.cooldownUntilMs > now) {
        coolingCandidates.push({ cand, until: st.cooldownUntilMs });
      } else {
        readyCandidates.push(cand);
      }
    }
    const orderedCandidates = readyCandidates.length > 0
      ? [
          ...readyCandidates,
          ...coolingCandidates.sort((a, b) => a.until - b.until).map((x) => x.cand),
        ]
      : coolingCandidates.sort((a, b) => a.until - b.until).map((x) => x.cand);

    const failovers: BackendFailoverEvent[] = [];
    let lastError: unknown = null;
    let prevAttempt: { backend: string; model: string; keyId: string; reason: string; status?: number; startedAt: number } | null = null;
    let minRequiredContext = 0;

    for (const cand of orderedCandidates) {
      if (minRequiredContext > 0 && cand.max_context_tokens <= minRequiredContext) {
        continue;
      }
      const backendInst = this.backends.get(cand.backend);
      const backendCfg = this.backendConfigs.get(cand.backend);
      if (!backendInst) continue;

      const keys = this.selectOrderedKeys(cand.backend);
      if (keys.length === 0) continue;

      for (const key of keys) {
        if (params.signal?.aborted) {
          throw new Error('Inference request aborted');
        }
        if (prevAttempt) {
          const ev: BackendFailoverEvent = {
            from_backend: prevAttempt.backend,
            from_model: prevAttempt.model,
            from_key_id: prevAttempt.keyId,
            to_backend: cand.backend,
            to_model: cand.model_id,
            to_key_id: key.id,
            reason: prevAttempt.reason,
            ...(prevAttempt.status !== undefined ? { http_status: prevAttempt.status } : {}),
            elapsed_ms: Math.max(0, this.nowFn() - prevAttempt.startedAt),
          };
          failovers.push(ev);
          try {
            params.onFailover?.(ev);
            params.request.onFailover?.(ev);
          } catch {
            // Event hooks must never break inference routing
          }
        }

        const attemptStarted = this.nowFn();
        const switchedProvider = !cand.is_primary;
        const effectiveMessages = switchedProvider
          ? sanitizeMessagesForProviderSwitch(params.request.messages)
          : params.request.messages;

        const modelEntryMaxOutput = backendCfg?.models?.find((m) => m.id === cand.model_id)?.max_output_tokens;
        const candidateMaxOutput =
          typeof modelEntryMaxOutput === 'number' && Number.isFinite(modelEntryMaxOutput) && modelEntryMaxOutput > 0
            ? Math.min(cand.max_output_tokens, Math.floor(modelEntryMaxOutput))
            : cand.max_output_tokens;
        const effectiveMaxTokens = params.request.maxTokens
          ? Math.min(params.request.maxTokens, candidateMaxOutput)
          : candidateMaxOutput;

        try {
          const response = await backendInst.chatCompletion(
            {
              ...params.request,
              model: cand.model_id,
              messages: effectiveMessages,
              reasoningMode: params.request.reasoningMode ?? cand.reasoning_mode,
              thinkingBudget: params.request.thinkingBudget ?? cand.thinking_budget,
              maxTokens: effectiveMaxTokens,
              apiKeyOverride: key.api_key,
              compatOverride: backendCfg?.compat,
            },
            params.signal,
          );
          const hasUsableOutput =
            (typeof response.content === 'string' && response.content.trim().length > 0) ||
            (Array.isArray(response.toolCalls) && response.toolCalls.length > 0);
          this.recordSuccess(cand.backend, key.id, cand.model_id, this.nowFn() - attemptStarted, {
            verified: hasUsableOutput,
          });
          return {
            response,
            resolvedBackend: cand.backend,
            resolvedModel: cand.model_id,
            resolvedKeyId: key.id,
            failovers,
          };
        } catch (err) {
          if (params.signal?.aborted) {
            throw err;
          }
          const classified = classifyGenericError(err, cand.backend);
          lastError = classified;
          this.recordFailure(cand.backend, key.id, cand.model_id, classified);

          if (!classified.retryable) {
            throw classified;
          }

          prevAttempt = {
            backend: cand.backend,
            model: cand.model_id,
            keyId: key.id,
            reason: classified.kind,
            status: classified.statusCode,
            startedAt: attemptStarted,
          };

          if (classified.kind === 'context_overflow') {
            minRequiredContext = Math.max(minRequiredContext, cand.max_context_tokens);
            break; // Skip remaining keys on same model; look for larger-context fallback
          }
          if (classified.shouldCooldownModel && !classified.shouldCooldownKey) {
            break; // Model/server down; immediately try next fallback model
          }
          // Otherwise (429 / 401 / 403 / 402): continue loop to next key on this backend first
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new BackendHttpError({
          backendName: params.capabilityName,
          kind: 'model_unavailable',
          message: `All model candidates and API keys failed for capability '${params.capabilityName}'`,
        });
  }

  /**
   * Returns a standard InferenceBackend facade backed by this router so all adapters
   * (`generic_agent`, `hybrid_two_stage`, `pi_worker` synthesis, etc.) gain transparent
   * multi-key rotation and fallback-chain failover without adapter-specific branching.
   */
  public createRoutedBackend(params: {
    capabilityName: string;
    dataPolicy: DataPolicy;
    networkScope?: 'local_only' | 'any';
    onFailover?: (event: BackendFailoverEvent) => void;
  }): InferenceBackend {
    const candidates = this.resolveCandidatesForCapability(params.capabilityName, {
      dataPolicy: params.dataPolicy,
      networkScope: params.networkScope,
    });
    const primary = candidates[0];
    const primaryBackend = primary ? this.backends.get(primary.backend) : undefined;
    const defaultCapabilities: BackendCapabilities = primaryBackend?.capabilities ?? {
      continuous_batching: true,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    };

    const router = this;
    return {
      name: primary?.backend ?? params.capabilityName,
      driver: primaryBackend?.driver ?? 'openai_compat',
      baseUrl: primaryBackend?.baseUrl ?? '',
      apiKey: primaryBackend?.apiKey ?? '',
      isLocal: candidates.length > 0 ? candidates.every((c) => Boolean(router.backends.get(c.backend)?.isLocal)) : Boolean(primaryBackend?.isLocal),
      capabilities: defaultCapabilities,
      async healthCheck(signal?: AbortSignal): Promise<BackendHealth> {
        let lastHealth: BackendHealth | null = null;
        const checked = new Set<string>();
        for (const cand of candidates) {
          if (checked.has(cand.backend)) continue;
          checked.add(cand.backend);
          const inst = router.backends.get(cand.backend);
          if (!inst) continue;
          const h = await inst.healthCheck(signal);
          if (h.ok) return h;
          lastHealth = h;
        }
        return (
          lastHealth ?? {
            ok: false,
            backend: params.capabilityName,
            driver: 'openai_compat',
            baseUrl: '',
            latencyMs: 0,
            models: [],
            error: 'No eligible backend configured',
          }
        );
      },
      async chatCompletion(
        request: ChatCompletionRequest,
        signal?: AbortSignal,
      ): Promise<ChatCompletionResponse> {
        const res = await router.chatCompletionWithFailover({
          capabilityName: params.capabilityName,
          dataPolicy: params.dataPolicy,
          networkScope: params.networkScope,
          request,
          signal,
          onFailover: params.onFailover,
        });
        return res.response;
      },
    };
  }
}
