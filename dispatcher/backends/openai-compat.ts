import { registerSecretForRedaction } from '../core/secret-hygiene.js';
import type {
  BackendCapabilities,
  BackendCompatOptions,
  BackendConfig,
  BackendHealth,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatToolCall,
  InferenceBackend,
  ReasoningMode,
} from '../core/types.js';

export type BackendFailureKind =
  | 'rate_limited'
  | 'auth_error'
  | 'quota_exhausted'
  | 'model_unavailable'
  | 'server_error'
  | 'timeout'
  | 'network_error'
  | 'context_overflow'
  | 'bad_request';

export class BackendHttpError extends Error {
  public readonly backendName: string;
  public readonly statusCode?: number;
  public readonly kind: BackendFailureKind;
  public readonly retryAfterMs?: number;
  public readonly retryable: boolean;
  public readonly shouldCooldownKey: boolean;
  public readonly shouldCooldownModel: boolean;

  constructor(params: {
    backendName: string;
    message: string;
    statusCode?: number;
    kind: BackendFailureKind;
    retryAfterMs?: number;
  }) {
    super(params.message);
    this.name = 'BackendHttpError';
    this.backendName = params.backendName;
    this.statusCode = params.statusCode;
    this.kind = params.kind;
    this.retryAfterMs = params.retryAfterMs;
    this.shouldCooldownKey =
      params.kind === 'rate_limited' ||
      params.kind === 'auth_error' ||
      params.kind === 'quota_exhausted';
    this.shouldCooldownModel =
      params.kind === 'model_unavailable' ||
      params.kind === 'server_error' ||
      params.kind === 'timeout' ||
      params.kind === 'network_error';
    this.retryable =
      this.shouldCooldownKey ||
      this.shouldCooldownModel ||
      params.kind === 'context_overflow';
  }
}

export function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.round(secs * 1000), 600_000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, 600_000) : 1000;
  }
  return undefined;
}

export function classifyHttpFailure(status: number, message: string): BackendFailureKind {
  const lower = message.toLowerCase();
  if (status === 429) return 'rate_limited';
  if (status === 402) return 'quota_exhausted';
  if (status === 401 || status === 403) {
    if (lower.includes('quota') || lower.includes('credit') || lower.includes('balance') || lower.includes('billing')) {
      return 'quota_exhausted';
    }
    return 'auth_error';
  }
  if (status === 404 || status === 410) return 'model_unavailable';
  if (status === 408 || status >= 500) return 'server_error';
  if (status === 400 || status === 422) {
    if (
      lower.includes('context_length') ||
      lower.includes('context length') ||
      lower.includes('maximum context') ||
      lower.includes('too many tokens') ||
      lower.includes('token limit')
    ) {
      return 'context_overflow';
    }
    if (lower.includes('quota') || lower.includes('insufficient_quota')) {
      return 'quota_exhausted';
    }
    if (lower.includes('model') && (lower.includes('not found') || lower.includes('does not exist') || lower.includes('decommissioned'))) {
      return 'model_unavailable';
    }
  }
  return 'bad_request';
}

interface OpenAIUsageWire {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
  time_to_first_token?: number;
  generation_tokens_per_second?: number;
}

interface OpenAIChatWireResponse {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: OpenAIUsageWire;
  error?: { message?: string };
}

export class OpenAICompatBackend implements InferenceBackend {
  public readonly name: string;
  public readonly driver: string;
  public readonly baseUrl: string;
  public readonly apiKey: string;
  public readonly isLocal: boolean;
  public readonly capabilities: BackendCapabilities;
  public readonly compat: BackendCompatOptions;
  protected readonly healthPath: string;
  private readonly modelMaxOutputTokens: Map<string, number>;

  constructor(name: string, config: BackendConfig) {
    registerSecretForRedaction(config.api_key);
    for (const k of config.api_keys ?? []) {
      if (k.api_key) registerSecretForRedaction(k.api_key);
    }
    this.name = name;
    this.driver = config.driver;
    this.baseUrl = config.base_url.replace(/\/+$/, '');
    this.apiKey = config.api_key;
    this.isLocal = config.is_local;
    this.capabilities = config.capabilities;
    this.compat = {
      send_chat_template_kwargs:
        config.compat?.send_chat_template_kwargs ?? (config.is_local || config.driver !== 'openai_compat'),
      send_response_format: config.compat?.send_response_format ?? true,
    };
    this.healthPath = config.health_check;
    this.modelMaxOutputTokens = new Map<string, number>();
    for (const m of config.models ?? []) {
      if (typeof m.max_output_tokens === 'number' && Number.isFinite(m.max_output_tokens) && m.max_output_tokens > 0) {
        this.modelMaxOutputTokens.set(m.id, Math.floor(m.max_output_tokens));
      }
    }
  }

  protected buildUrl(endpointPath: string): string {
    if (endpointPath.startsWith('http://') || endpointPath.startsWith('https://')) {
      return endpointPath;
    }
    const cleanEndpoint = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    if (this.baseUrl.endsWith('/v1') && cleanEndpoint.startsWith('/v1/')) {
      return `${this.baseUrl}${cleanEndpoint.slice(3)}`;
    }
    return `${this.baseUrl}${cleanEndpoint}`;
  }

  protected translateReasoningParams(
    reasoningMode?: ReasoningMode,
    thinkingBudget?: number,
    compatOverride?: BackendCompatOptions,
  ): Record<string, unknown> {
    if (!reasoningMode) return {};
    const sendTemplateKwargs =
      compatOverride?.send_chat_template_kwargs ?? this.compat.send_chat_template_kwargs ?? true;
    if (reasoningMode === 'off') {
      return sendTemplateKwargs ? { chat_template_kwargs: { enable_thinking: false } } : {};
    }
    const extra: Record<string, unknown> = {};
    if (sendTemplateKwargs) {
      extra['chat_template_kwargs'] = { enable_thinking: true };
    }
    if (this.driver === 'vllm_openai' || this.driver === 'sglang_openai') {
      extra['reasoning_effort'] = reasoningMode;
    }
    if (thinkingBudget && thinkingBudget > 0) {
      extra['thinking_budget'] = thinkingBudget;
    }
    return extra;
  }

  public async healthCheck(signal?: AbortSignal): Promise<BackendHealth> {
    const start = Date.now();
    const url = this.buildUrl(this.healthPath);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const combinedSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {},
          signal: combinedSignal,
        });
        const latencyMs = Date.now() - start;
        if (!res.ok) {
          return {
            ok: false,
            backend: this.name,
            driver: this.driver,
            baseUrl: this.baseUrl,
            latencyMs,
            models: [],
            error: `HTTP ${res.status} ${res.statusText}`,
          };
        }
        const json = (await res.json()) as { data?: Array<{ id?: string }> };
        const models = Array.isArray(json.data)
          ? json.data.map((m) => m.id).filter((id): id is string => typeof id === 'string')
          : [];
        return {
          ok: true,
          backend: this.name,
          driver: this.driver,
          baseUrl: this.baseUrl,
          latencyMs,
          models,
        };
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      return {
        ok: false,
        backend: this.name,
        driver: this.driver,
        baseUrl: this.baseUrl,
        latencyMs: Date.now() - start,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async chatCompletion(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    const url = this.buildUrl('/v1/chat/completions');
    const effectiveApiKey =
      request.apiKeyOverride !== undefined ? request.apiKeyOverride : this.apiKey;
    const sendResponseFormat =
      request.compatOverride?.send_response_format ?? this.compat.send_response_format ?? true;

    const requestedMaxTokens = request.maxTokens ?? 4096;
    const modelMaxOutputLimit = this.modelMaxOutputTokens.get(request.model);
    const effectiveMaxTokens =
      modelMaxOutputLimit !== undefined && modelMaxOutputLimit > 0
        ? Math.min(requestedMaxTokens, modelMaxOutputLimit)
        : requestedMaxTokens;

    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      max_tokens: effectiveMaxTokens,
      temperature: request.temperature ?? 0.1,
      ...this.translateReasoningParams(
        request.reasoningMode,
        request.thinkingBudget,
        request.compatOverride,
      ),
    };

    if (request.tools && request.tools.length > 0) {
      body['tools'] = request.tools;
      body['tool_choice'] = request.toolChoice ?? 'auto';
    }

    if (request.jsonSchema && sendResponseFormat) {
      if (this.capabilities.native_grammar) {
        body['response_format'] = {
          type: 'json_schema',
          json_schema: {
            name: 'kestreldock_result',
            strict: true,
            schema: request.jsonSchema,
          },
        };
      } else {
        body['response_format'] = { type: 'json_object' };
      }
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(effectiveApiKey ? { Authorization: `Bearer ${effectiveApiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout/i.test(msg));
      throw new BackendHttpError({
        backendName: this.name,
        kind: isTimeout ? 'timeout' : 'network_error',
        message: `InferenceBackend '${this.name}' ${isTimeout ? 'timeout' : 'network error'}: ${msg}`,
      });
    }

    const rawText = await res.text();
    let data: OpenAIChatWireResponse = {};
    try {
      data = rawText ? (JSON.parse(rawText) as OpenAIChatWireResponse) : {};
    } catch {
      if (!res.ok) {
        const snippet = rawText.trim().slice(0, 200);
        const msg = snippet || `HTTP ${res.status} ${res.statusText}`;
        throw new BackendHttpError({
          backendName: this.name,
          statusCode: res.status,
          kind: classifyHttpFailure(res.status, msg),
          retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
          message: `InferenceBackend '${this.name}' error (HTTP ${res.status}): ${msg}`,
        });
      }
      throw new BackendHttpError({
        backendName: this.name,
        statusCode: res.status,
        kind: 'server_error',
        message: `InferenceBackend '${this.name}' returned malformed JSON response`,
      });
    }

    if (!res.ok) {
      const msg = data.error?.message ?? `HTTP ${res.status} ${res.statusText}`;
      throw new BackendHttpError({
        backendName: this.name,
        statusCode: res.status,
        kind: classifyHttpFailure(res.status, msg),
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        message: `InferenceBackend '${this.name}' error: ${msg}`,
      });
    }

    const choice = data.choices?.[0];
    const content = choice?.message?.content ?? '';
    const reasoningContent = choice?.message?.reasoning_content ?? undefined;
    const rawToolCalls = choice?.message?.tool_calls;
    const toolCalls: ChatToolCall[] | undefined =
      Array.isArray(rawToolCalls) && rawToolCalls.length > 0
        ? rawToolCalls
            .filter((tc) => tc?.function?.name)
            .map((tc, idx) => ({
              id: tc.id || `call_${idx + 1}`,
              type: 'function' as const,
              function: {
                name: tc.function!.name!,
                arguments:
                  typeof tc.function?.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function?.arguments ?? {}),
              },
            }))
        : undefined;
    const usage = data.usage ?? {};

    return {
      content,
      reasoningContent,
      toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      finishReason: choice?.finish_reason ?? null,
      model: data.model ?? request.model,
      usage: {
        promptTokens: usage.prompt_tokens ?? 0,
        completionTokens: usage.completion_tokens ?? 0,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
        totalTokens: usage.total_tokens ?? 0,
        ttftMs:
          typeof usage.time_to_first_token === 'number'
            ? Math.round(usage.time_to_first_token * 1000)
            : undefined,
        tokPerSec: usage.generation_tokens_per_second,
      },
    };
  }
}
