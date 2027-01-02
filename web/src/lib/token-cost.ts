/**
 * P58.1b: Lightweight, zero-dependency token & estimated cost formatter for
 * live chat working bubbles and TaskDetailModal overview cards.
 */

export interface LiveTokenUsageView {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  estimatedOutputTokens?: number;
  modelCalls?: number;
  model?: string;
  estimatedCostUsd?: number | null;
}

interface ModelPricePerMillion {
  input: number;
  cachedInput: number;
  output: number;
}

const FRONTEND_MODEL_PRICING: ReadonlyArray<{ pattern: RegExp; rates: ModelPricePerMillion }> = [
  {
    pattern: /(?:^|\/)(?:local|ollama|omlx|vllm|llama\.cpp|lmstudio|mlx-community|gguf)|[:@](?:\d+(?:\.\d+)?[bm]|latest|fp16|bf16|q[2-8]_[a-z0-9_]+|instruct|chat)\b|(?:^|[-_/])(?:gguf|mlx|4bit|8bit|awq|gptq|exl2|distill)(?:[-_/]|$)/i,
    rates: { input: 0, cachedInput: 0, output: 0 },
  },
  { pattern: /gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini/i, rates: { input: 0.15, cachedInput: 0.075, output: 0.6 } },
  { pattern: /gpt-4\.1-nano|gpt-5-nano/i, rates: { input: 0.1, cachedInput: 0.025, output: 0.4 } },
  { pattern: /gpt-4\.1|gpt-4o|gpt-5/i, rates: { input: 2.5, cachedInput: 1.25, output: 10.0 } },
  { pattern: /\bo[34]-mini\b/i, rates: { input: 1.1, cachedInput: 0.55, output: 4.4 } },
  { pattern: /\bo[13]\b/i, rates: { input: 10.0, cachedInput: 2.5, output: 40.0 } },
  { pattern: /claude-.*haiku/i, rates: { input: 0.8, cachedInput: 0.08, output: 4.0 } },
  { pattern: /claude-.*opus/i, rates: { input: 15.0, cachedInput: 1.5, output: 75.0 } },
  { pattern: /claude-/i, rates: { input: 3.0, cachedInput: 0.3, output: 15.0 } },
  { pattern: /gemini-.*flash-lite/i, rates: { input: 0.075, cachedInput: 0.018, output: 0.3 } },
  { pattern: /gemini-.*flash/i, rates: { input: 0.15, cachedInput: 0.0375, output: 0.6 } },
  { pattern: /gemini-.*pro/i, rates: { input: 1.25, cachedInput: 0.31, output: 10.0 } },
  { pattern: /deepseek-reasoner|deepseek-r1/i, rates: { input: 0.55, cachedInput: 0.14, output: 2.19 } },
  { pattern: /deepseek/i, rates: { input: 0.27, cachedInput: 0.07, output: 1.1 } },
  { pattern: /qwen.*max/i, rates: { input: 1.6, cachedInput: 0.4, output: 6.4 } },
  { pattern: /qwen.*plus|qwen.*coder/i, rates: { input: 0.4, cachedInput: 0.1, output: 1.2 } },
  { pattern: /qwen.*turbo|qwen.*flash/i, rates: { input: 0.05, cachedInput: 0.012, output: 0.2 } },
  { pattern: /glm-4|glm-5|kimi|moonshot|minimax/i, rates: { input: 0.5, cachedInput: 0.15, output: 1.5 } },
];

export function estimateModelCostUsd(input: {
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}): number | null {
  const model = (input.model ?? '').trim();
  if (!model) return null;
  const entry = FRONTEND_MODEL_PRICING.find((row) => row.pattern.test(model));
  if (!entry) return null;
  const prompt = Math.max(0, Number.isFinite(input.promptTokens) ? input.promptTokens : 0);
  const cached = Math.min(prompt, Math.max(0, Number.isFinite(input.cachedTokens ?? 0) ? (input.cachedTokens ?? 0) : 0));
  const uncachedPrompt = Math.max(0, prompt - cached);
  const completion = Math.max(0, Number.isFinite(input.completionTokens) ? input.completionTokens : 0);
  const usd =
    (uncachedPrompt * entry.rates.input +
      cached * entry.rates.cachedInput +
      completion * entry.rates.output) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export function formatCompactTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatEstimatedCostLabel(costUsd: number | null | undefined, zh: boolean): string | null {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) return null;
  if (costUsd === 0) return zh ? '本地免费' : 'local $0';
  if (costUsd < 0.0001) return '<$0.0001';
  if (costUsd < 0.01) return `~$${costUsd.toFixed(4)}`;
  return `~$${costUsd.toFixed(3)}`;
}

/**
 * Formats a compact live token + optional cost label for the active streaming bubble.
 * Returns `null` when no token telemetry is available yet so the UI stays quiet.
 */
export function formatLiveTokenMeter(
  usage: LiveTokenUsageView | null | undefined,
  zh: boolean,
): string | null {
  if (!usage) return null;
  const reportedTotal = typeof usage.totalTokens === 'number' && usage.totalTokens > 0 ? usage.totalTokens : 0;
  const estOut = typeof usage.estimatedOutputTokens === 'number' && usage.estimatedOutputTokens > 0 ? usage.estimatedOutputTokens : 0;

  if (reportedTotal > 0) {
    const tokLabel = `${formatCompactTokenCount(reportedTotal)} tok`;
    const costLabel = formatEstimatedCostLabel(usage.estimatedCostUsd, zh);
    return costLabel ? `${tokLabel} · ${costLabel}` : tokLabel;
  }
  if (estOut > 0) {
    return `~${formatCompactTokenCount(estOut)} tok`;
  }
  return null;
}

export function formatTaskTokenBreakdown(
  metrics: Record<string, unknown>,
  modelId: string | null | undefined,
  zh: boolean,
): { tokenSummary: string | null; costSummary: string | null } {
  const prompt = typeof metrics['promptTokens'] === 'number' && Number.isFinite(metrics['promptTokens']) ? metrics['promptTokens'] : 0;
  const completion = typeof metrics['completionTokens'] === 'number' && Number.isFinite(metrics['completionTokens']) ? metrics['completionTokens'] : 0;
  const cached = typeof metrics['cachedTokens'] === 'number' && Number.isFinite(metrics['cachedTokens']) ? metrics['cachedTokens'] : 0;
  const reasoning = typeof metrics['reasoningTokens'] === 'number' && Number.isFinite(metrics['reasoningTokens']) ? metrics['reasoningTokens'] : 0;
  const total = prompt + completion;
  if (total <= 0) return { tokenSummary: null, costSummary: null };

  const extras: string[] = [];
  if (cached > 0) extras.push(zh ? `缓存 ${formatCompactTokenCount(cached)}` : `cached ${formatCompactTokenCount(cached)}`);
  if (reasoning > 0) extras.push(zh ? `思考 ${formatCompactTokenCount(reasoning)}` : `reasoning ${formatCompactTokenCount(reasoning)}`);
  const base = `${formatCompactTokenCount(total)} (in ${formatCompactTokenCount(prompt)} / out ${formatCompactTokenCount(completion)})`;
  const tokenSummary = extras.length > 0 ? `${base} · ${extras.join(', ')}` : base;

  const usd = estimateModelCostUsd({
    model: modelId,
    promptTokens: prompt,
    completionTokens: completion,
    cachedTokens: cached,
  });
  const costSummary = formatEstimatedCostLabel(usd, zh);
  return { tokenSummary, costSummary };
}
