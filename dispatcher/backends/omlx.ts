import type { BackendConfig, ReasoningMode } from '../core/types.js';
import { OpenAICompatBackend } from './openai-compat.js';

/**
 * oMLX OpenAI-compatible inference backend for Apple Silicon.
 * Supports Continuous Batching, Paged SSD Prefix Cache telemetry,
 * and Qwen4 thinking-mode dialect mapping.
 */
export class OmlxBackend extends OpenAICompatBackend {
  constructor(name: string, config: BackendConfig) {
    super(name, config);
  }

  protected override translateReasoningParams(
    reasoningMode?: ReasoningMode,
    _thinkingBudget?: number,
  ): Record<string, unknown> {
    if (!reasoningMode) return {};
    if (reasoningMode === 'off') {
      return {
        chat_template_kwargs: { enable_thinking: false },
      };
    }
    return {
      reasoning_effort: reasoningMode,
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: reasoningMode },
    };
  }
}
