import { redactSensitiveText } from './secret-hygiene.js';

export interface LiveTextDeltaChunk {
  seq: number;
  text: string;
  reset?: boolean;
}

type LiveTextListener = (chunk: LiveTextDeltaChunk) => void;

interface RunStreamState {
  accumulated: string;
  pending: string;
  pendingReset: boolean;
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
    if (!st.pendingReset && st.pending.length === 0) return;

    const text = st.pending;
    const reset = st.pendingReset;
    st.pending = '';
    st.pendingReset = false;
    st.seq += 1;
    const chunk: LiveTextDeltaChunk = {
      seq: st.seq,
      text,
      ...(reset ? { reset: true } : {}),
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

  public reset(runId: string): void {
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

  public getSnapshot(runId: string): string {
    return this.runs.get(runId)?.accumulated ?? '';
  }

  public subscribe(runId: string, listener: LiveTextListener): () => void {
    const st = this.getOrCreate(runId);
    // Flush pending first so replay includes everything already pushed
    this.flush(runId);
    st.listeners.add(listener);
    if (st.accumulated.length > 0) {
      try {
        listener({ seq: st.seq, text: st.accumulated, reset: true });
      } catch {
        // ignore
      }
    }
    return () => {
      const cur = this.runs.get(runId);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0 && !cur.accumulated && !cur.pending && !cur.evictTimer) {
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
