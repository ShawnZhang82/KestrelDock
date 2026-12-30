export const LOCAL_MODEL_TIMEOUT_MAX_SECONDS = 3600;

/**
 * Multiplier applied to role default timeout_seconds ONLY when the task resolves to a local model backend
 * (LLM inference on local nodes is typically much slower than cloud APIs). Explicit caller timeout_seconds
 * and tool_worker tasks are never modified.
 */
export function resolveLocalModelTimeoutMultiplier(envValue?: string): number {
  const raw = envValue ?? process.env['KDK_LOCAL_MODEL_TIMEOUT_MULTIPLIER'];
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return 2;
  return Math.max(1, Math.min(4, n));
}

export function computeTaskTimeoutSeconds(input: {
  roleTimeoutSeconds: number;
  requestedTimeoutSeconds?: number;
  backendIsLocal: boolean;
  adapterKind: 'model' | 'tool';
  multiplier?: number;
}): number {
  if (
    input.requestedTimeoutSeconds !== undefined
    && Number.isFinite(input.requestedTimeoutSeconds)
    && input.requestedTimeoutSeconds > 0
  ) {
    return Math.floor(input.requestedTimeoutSeconds);
  }
  const base = Math.max(5, Math.floor(input.roleTimeoutSeconds || 240));
  if (!input.backendIsLocal || input.adapterKind !== 'model') return base;
  const m = input.multiplier ?? 2;
  const safeMult = Number.isFinite(m) ? Math.max(1, Math.min(4, m)) : 2;
  return Math.min(LOCAL_MODEL_TIMEOUT_MAX_SECONDS, Math.max(base, Math.ceil(base * safeMult)));
}
