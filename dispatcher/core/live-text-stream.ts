import { redactSensitiveText } from './secret-hygiene.js';

export interface LiveTokenUsageSnapshot {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens: number;
  modelCalls?: number;
  model?: string;
  estimatedCostUsd?: number | null;
}

export interface LiveTextDeltaChunk {
  seq: number;
  text: string;
  reset?: boolean;
  /** Live CJK-aware estimated output token count for the current streamed message. */
  estimatedOutputTokens?: number;
  /** Cumulative reported token usage & estimated USD cost across completed turns in this run (`null` on explicit clear). */
  usage?: LiveTokenUsageSnapshot | null;
}

/**
 * Lightweight CJK-aware token count heuristic for real-time streaming display before
 * the upstream model emits its final `usage` frame.
 */
export function estimateStreamTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.72 + other * 0.26));
}

interface ModelPricePerMillion {
  input: number;
  cachedInput: number;
  output: number;
}

const MODEL_PRICING_TABLE: ReadonlyArray<{ pattern: RegExp; rates: ModelPricePerMillion }> = [
  // Local / self-hosted models (prefixes, Ollama size tags, quantization/MLX/GGUF suffixes) => $0
  {
    pattern: /(?:^|\/)(?:local|ollama|omlx|vllm|llama\.cpp|lmstudio|mlx-community|gguf)|[:@](?:\d+(?:\.\d+)?[bm]|latest|fp16|bf16|q[2-8]_[a-z0-9_]+|instruct|chat)\b|(?:^|[-_/])(?:gguf|mlx|4bit|8bit|awq|gptq|exl2|distill)(?:[-_/]|$)/i,
    rates: { input: 0, cachedInput: 0, output: 0 },
  },
  // OpenAI family
  { pattern: /gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini/i, rates: { input: 0.15, cachedInput: 0.075, output: 0.6 } },
  { pattern: /gpt-4\.1-nano|gpt-5-nano/i, rates: { input: 0.1, cachedInput: 0.025, output: 0.4 } },
  { pattern: /gpt-4\.1|gpt-4o|gpt-5/i, rates: { input: 2.5, cachedInput: 1.25, output: 10.0 } },
  { pattern: /\bo[34]-mini\b/i, rates: { input: 1.1, cachedInput: 0.55, output: 4.4 } },
  { pattern: /\bo[13]\b/i, rates: { input: 10.0, cachedInput: 2.5, output: 40.0 } },
  // Anthropic Claude family
  { pattern: /claude-.*haiku/i, rates: { input: 0.8, cachedInput: 0.08, output: 4.0 } },
  { pattern: /claude-.*opus/i, rates: { input: 15.0, cachedInput: 1.5, output: 75.0 } },
  { pattern: /claude-/i, rates: { input: 3.0, cachedInput: 0.3, output: 15.0 } },
  // Google Gemini family
  { pattern: /gemini-.*flash-lite/i, rates: { input: 0.075, cachedInput: 0.018, output: 0.3 } },
  { pattern: /gemini-.*flash/i, rates: { input: 0.15, cachedInput: 0.0375, output: 0.6 } },
  { pattern: /gemini-.*pro/i, rates: { input: 1.25, cachedInput: 0.31, output: 10.0 } },
  // DeepSeek / Qwen / GLM / Kimi / MiniMax cloud APIs
  { pattern: /deepseek-reasoner|deepseek-r1/i, rates: { input: 0.55, cachedInput: 0.14, output: 2.19 } },
  { pattern: /deepseek/i, rates: { input: 0.27, cachedInput: 0.07, output: 1.1 } },
  { pattern: /qwen.*max/i, rates: { input: 1.6, cachedInput: 0.4, output: 6.4 } },
  { pattern: /qwen.*plus|qwen.*coder/i, rates: { input: 0.4, cachedInput: 0.1, output: 1.2 } },
  { pattern: /qwen.*turbo|qwen.*flash/i, rates: { input: 0.05, cachedInput: 0.012, output: 0.2 } },
  { pattern: /glm-4|glm-5|kimi|moonshot|minimax/i, rates: { input: 0.5, cachedInput: 0.15, output: 1.5 } },
];

/**
 * Estimates USD cost for a model call from token breakdown.
 * Returns `0` for recognized local models, a non-negative USD number for recognized
 * cloud models, or `null` when model pricing is unknown.
 */
export function estimateTokenCostUsd(input: {
  model?: string | null;
  isLocal?: boolean;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}): number | null {
  if (input.isLocal) return 0;
  const model = (input.model ?? '').trim();
  if (!model) return null;
  const entry = MODEL_PRICING_TABLE.find((row) => row.pattern.test(model));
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

type LiveTextListener = (chunk: LiveTextDeltaChunk) => void;

interface RunStreamState {
  accumulated: string;
  pending: string;
  pendingReset: boolean;
  pendingUsageDirty: boolean;
  pendingUsageCleared: boolean;
  usage: LiveTokenUsageSnapshot | null;
  seq: number;
  inThinkBlock: boolean;
  thinkCarry: string;
  flushTimer: NodeJS.Timeout | null;
  evictTimer: NodeJS.Timeout | null;
  listeners: Set<LiveTextListener>;
  updatedAt: number;
}

const MAX_ACCUMULATED_CHARS = 64 * 1024;
const MAX_TRACKED_RUNS = 200;
const DEFAULT_COALESCE_MS = 80;
const COMPLETED_TTL_MS = 60_000;

/**
 * Stateful incremental stripper for inline `<think>...</think>` blocks so
 * reasoning tags split across arbitrary token boundaries never leak into
 * user-facing live streaming text.
 */
function stripThinkIncremental(
  state: Pick<RunStreamState, 'inThinkBlock' | 'thinkCarry'>,
  raw: string,
): string {
  const input = state.thinkCarry + raw;
  state.thinkCarry = '';
  let out = '';
  let i = 0;

  while (i < input.length) {
    if (state.inThinkBlock) {
      const closeIdx = input.indexOf('</think>', i);
      if (closeIdx >= 0) {
        state.inThinkBlock = false;
        i = closeIdx + '</think>'.length;
        continue;
      }
      // Keep tail up to 7 chars in case `</think>` spans next chunk boundary
      const keepFrom = Math.max(i, input.length - 7);
      state.thinkCarry = input.slice(keepFrom);
      break;
    }

    const openIdx = input.indexOf('<think>', i);
    if (openIdx >= 0) {
      out += input.slice(i, openIdx);
      state.inThinkBlock = true;
      i = openIdx + '<think>'.length;
      continue;
    }

    // Check if end of input could be a partial `<think>` prefix
    let partialStart = -1;
    for (let len = Math.min(6, input.length - i); len >= 1; len -= 1) {
      if ('<think>'.startsWith(input.slice(input.length - len))) {
        partialStart = input.length - len;
        break;
      }
    }
    if (partialStart >= 0) {
      out += input.slice(i, partialStart);
      state.thinkCarry = input.slice(partialStart);
    } else {
      out += input.slice(i);
    }
    break;
  }

  return out;
}

/**
 * P58.1b: Pure in-memory, coalesced token-level text delta bus keyed by `runId`.
 * Zero SQLite writes per token; supports replay-on-subscribe, `<think>` suppression,
 * secret redaction, and bounded memory with automatic post-terminal GC.
 */
export class LiveTextStreamBus {
  private readonly runs = new Map<string, RunStreamState>();
  private readonly coalesceMs: number;

  constructor(options?: { coalesceMs?: number }) {
    this.coalesceMs =
      typeof options?.coalesceMs === 'number' && options.coalesceMs >= 0
        ? Math.floor(options.coalesceMs)
        : DEFAULT_COALESCE_MS;
  }

  private getOrCreate(runId: string): RunStreamState {
    let st = this.runs.get(runId);
    if (st) {
      st.updatedAt = Date.now();
      return st;
    }
    if (this.runs.size >= MAX_TRACKED_RUNS) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.runs) {
        if (v.listeners.size === 0 && v.updatedAt < oldestTs) {
          oldestTs = v.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) this.deleteState(oldestKey);
    }
    st = {
      accumulated: '',
      pending: '',
      pendingReset: false,
      pendingUsageDirty: false,
      pendingUsageCleared: false,
      usage: null,
      seq: 0,
      inThinkBlock: false,
      thinkCarry: '',
      flushTimer: null,
      evictTimer: null,
      listeners: new Set(),
      updatedAt: Date.now(),
    };
    this.runs.set(runId, st);
    return st;
  }

  private deleteState(runId: string): void {
    const st = this.runs.get(runId);
    if (!st) return;
    if (st.flushTimer) clearTimeout(st.flushTimer);
    if (st.evictTimer) clearTimeout(st.evictTimer);
    this.runs.delete(runId);
  }

  private flush(runId: string): void {
    const st = this.runs.get(runId);
    if (!st) return;
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = null;
    }
    if (!st.pendingReset && st.pending.length === 0 && !st.pendingUsageDirty) return;

    const text = st.pending;
    const reset = st.pendingReset;
    const usageCleared = st.pendingUsageCleared;
    st.pending = '';
    st.pendingReset = false;
    st.pendingUsageDirty = false;
    st.pendingUsageCleared = false;
    st.seq += 1;
    const estimatedOutputTokens = st.accumulated ? estimateStreamTokens(st.accumulated) : 0;
    const chunk: LiveTextDeltaChunk = {
      seq: st.seq,
      text,
      ...(reset ? { reset: true } : {}),
      ...(estimatedOutputTokens > 0 ? { estimatedOutputTokens } : {}),
      ...(st.usage ? { usage: st.usage } : usageCleared ? { usage: null } : {}),
    };
    for (const listener of Array.from(st.listeners)) {
      try {
        listener(chunk);
      } catch {
        // Isolate listener failures
      }
    }
  }

  public pushDelta(runId: string, rawText: string): void {
    if (!runId || !rawText) return;
    const st = this.getOrCreate(runId);
    if (st.evictTimer) {
      clearTimeout(st.evictTimer);
      st.evictTimer = null;
    }
    const visible = stripThinkIncremental(st, rawText);
    if (!visible) return;
    const safe = redactSensitiveText(visible);
    if (!safe) return;

    const remaining = MAX_ACCUMULATED_CHARS - st.accumulated.length;
    if (remaining <= 0) return;
    const clipped = safe.slice(0, remaining);
    st.accumulated += clipped;
    st.pending += clipped;
    st.updatedAt = Date.now();

    if (this.coalesceMs === 0) {
      this.flush(runId);
    } else if (!st.flushTimer) {
      st.flushTimer = setTimeout(() => this.flush(runId), this.coalesceMs);
      st.flushTimer.unref();
    }
  }

  public reset(runId: string, options?: { clearUsage?: boolean }): void {
    if (!runId) return;
    const st = this.getOrCreate(runId);
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = null;
    }
    if (st.evictTimer) {
      clearTimeout(st.evictTimer);
      st.evictTimer = null;
    }
    st.accumulated = '';
    st.pending = '';
    st.inThinkBlock = false;
    st.thinkCarry = '';
    st.pendingReset = true;
    if (options?.clearUsage) {
      st.usage = null;
      st.pendingUsageCleared = true;
    }
    st.updatedAt = Date.now();
    this.flush(runId);
  }

  public complete(runId: string): void {
    const st = this.runs.get(runId);
    if (!st) return;
    if (!st.inThinkBlock && st.thinkCarry) {
      const safeTail = redactSensitiveText(st.thinkCarry);
      st.thinkCarry = '';
      const remaining = MAX_ACCUMULATED_CHARS - st.accumulated.length;
      if (safeTail && remaining > 0) {
        const clipped = safeTail.slice(0, remaining);
        st.accumulated += clipped;
        st.pending += clipped;
      }
    }
    this.flush(runId);
    if (st.evictTimer) clearTimeout(st.evictTimer);
    st.evictTimer = setTimeout(() => this.deleteState(runId), COMPLETED_TTL_MS);
    st.evictTimer.unref();
  }

  public pushUsage(
    runId: string,
    usage: Omit<LiveTokenUsageSnapshot, 'estimatedCostUsd'> & { isLocal?: boolean; estimatedCostUsd?: number | null },
  ): void {
    if (!runId) return;
    const st = this.getOrCreate(runId);
    if (st.evictTimer) {
      clearTimeout(st.evictTimer);
      st.evictTimer = null;
    }
    const promptTokens = Math.max(0, Math.round(usage.promptTokens || 0));
    const completionTokens = Math.max(0, Math.round(usage.completionTokens || 0));
    const cachedTokens = Math.max(0, Math.round(usage.cachedTokens || 0));
    const reasoningTokens = Math.max(0, Math.round(usage.reasoningTokens || 0));
    const totalTokens = Math.max(promptTokens + completionTokens, Math.round(usage.totalTokens || 0));
    const estimatedCostUsd =
      usage.estimatedCostUsd !== undefined
        ? usage.estimatedCostUsd
        : estimateTokenCostUsd({
            model: usage.model,
            isLocal: usage.isLocal,
            promptTokens,
            completionTokens,
            cachedTokens,
          });
    st.usage = {
      promptTokens,
      completionTokens,
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      totalTokens,
      ...(usage.modelCalls !== undefined ? { modelCalls: usage.modelCalls } : {}),
      ...(usage.model ? { model: usage.model } : {}),
      estimatedCostUsd,
    };
    st.pendingUsageDirty = true;
    st.pendingUsageCleared = false;
    st.updatedAt = Date.now();
    this.flush(runId);
  }

  public getUsage(runId: string): LiveTokenUsageSnapshot | null {
    return this.runs.get(runId)?.usage ?? null;
  }

  public getSnapshot(runId: string): string {
    return this.runs.get(runId)?.accumulated ?? '';
  }

  public subscribe(runId: string, listener: LiveTextListener): () => void {
    const st = this.getOrCreate(runId);
    // Flush pending first so replay includes everything already pushed
    this.flush(runId);
    st.listeners.add(listener);
    if (st.accumulated.length > 0 || st.usage) {
      try {
        const estimatedOutputTokens = st.accumulated ? estimateStreamTokens(st.accumulated) : 0;
        listener({
          seq: st.seq,
          text: st.accumulated,
          reset: true,
          ...(estimatedOutputTokens > 0 ? { estimatedOutputTokens } : {}),
          ...(st.usage ? { usage: st.usage } : {}),
        });
      } catch {
        // ignore
      }
    }
    return () => {
      const cur = this.runs.get(runId);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0 && !cur.accumulated && !cur.pending && !cur.usage && !cur.evictTimer) {
        this.deleteState(runId);
      }
    };
  }

  public close(): void {
    for (const key of Array.from(this.runs.keys())) {
      this.deleteState(key);
    }
  }
}
