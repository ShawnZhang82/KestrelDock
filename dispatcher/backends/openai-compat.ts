import { registerSecretForRedaction } from '../core/secret-hygiene.js';
import type {
  BackendCapabilities,
  BackendConfig,
  BackendHealth,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatToolCall,
  InferenceBackend,
  ReasoningMode,
} from '../core/types.js';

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
  protected readonly healthPath: string;

  constructor(name: string, config: BackendConfig) {
    registerSecretForRedaction(config.api_key);
    this.name = name;
    this.driver = config.driver;
    this.baseUrl = config.base_url.replace(/\/+$/, '');
    this.apiKey = config.api_key;
    this.isLocal = config.is_local;
    this.capabilities = config.capabilities;
    this.healthPath = config.health_check;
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
  ): Record<string, unknown> {
    if (!reasoningMode) return {};
    if (reasoningMode === 'off') {
      return {
        chat_template_kwargs: { enable_thinking: false },
      };
    }
    const extra: Record<string, unknown> = {
      chat_template_kwargs: { enable_thinking: true },
    };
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
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 2048,
      temperature: request.temperature ?? 0.1,
      ...this.translateReasoningParams(request.reasoningMode, request.thinkingBudget),
    };

    if (request.tools && request.tools.length > 0) {
      body['tools'] = request.tools;
      body['tool_choice'] = request.toolChoice ?? 'auto';
    }

    if (request.jsonSchema) {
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

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });

    const data = (await res.json()) as OpenAIChatWireResponse;
    if (!res.ok) {
      const msg = data.error?.message ?? `HTTP ${res.status} ${res.statusText}`;
      throw new Error(`InferenceBackend '${this.name}' error: ${msg}`);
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
