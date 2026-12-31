import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface NodeQualityBucket {
  nodeId: string;
  roleKey: string;
  totalCalls: number;
  succeededCalls: number;
  failedCalls: number;
  consecutiveFailures: number;
  emaLatencyMs: number | null;
  lastOutcomeAtMs: number;
  circuitOpenUntilMs: number | null;
}

export interface NodeQualityEvaluation {
  eligible: boolean;
  reasonCode: string;
  scoreAdjustment: number;
  successRate: number | null;
  emaLatencyMs: number | null;
  circuitOpen: boolean;
}

export interface NodeQualityLedgerOptions {
  /** Consecutive failures required to open per-node quality cooldown circuit (default 3). */
  failureThreshold?: number;
  /** Cooldown duration in ms while circuit is open (default 60_000). */
  cooldownMs?: number;
  /** Max age in ms before old outcomes decay out of consideration (default 6 hours). */
  staleAfterMs?: number;
  /** P56.6: Optional JSON file path for atomic persistence across Hub restarts. */
  storagePath?: string | null;
  /** P56.5: Optional callback fired when a node transitions into circuit-open cooldown. */
  onCircuitOpened?: (info: { nodeId: string; roleKey: string; consecutiveFailures: number; circuitOpenUntilMs: number }) => void;
  nowFn?: () => number;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 6 * 60 * 60_000;

/**
 * P54.2: Quality-Aware Federation Routing Ledger + Per-Node Execution Circuit Breaker.
 * Tracks rolling execution success/failure rates, EMA latency, and consecutive failure
 * cooldowns so `'auto'` placement prefers reliably fast peers and avoids flaky nodes.
 */
export class NodeQualityLedger {
  private readonly buckets = new Map<string, NodeQualityBucket>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly staleAfterMs: number;
  private readonly storagePath: string | null;
  private onCircuitOpened?: (info: { nodeId: string; roleKey: string; consecutiveFailures: number; circuitOpenUntilMs: number }) => void;
  private readonly nowFn: () => number;

  constructor(options: NodeQualityLedgerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.round(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD));
    this.cooldownMs = Math.max(1_000, Math.round(options.cooldownMs ?? DEFAULT_COOLDOWN_MS));
    this.staleAfterMs = Math.max(10_000, Math.round(options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS));
    this.storagePath = options.storagePath ? path.resolve(options.storagePath) : null;
    this.onCircuitOpened = options.onCircuitOpened;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.loadFromDisk();
  }

  public setOnCircuitOpened(
    cb?: (info: { nodeId: string; roleKey: string; consecutiveFailures: number; circuitOpenUntilMs: number }) => void,
  ): void {
    this.onCircuitOpened = cb;
  }

  private loadFromDisk(): void {
    if (!this.storagePath || !fs.existsSync(this.storagePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as { buckets?: NodeQualityBucket[] };
      if (!Array.isArray(raw?.buckets)) return;
      const now = this.nowFn();
      for (const b of raw.buckets) {
        if (!b || typeof b.nodeId !== 'string' || typeof b.roleKey !== 'string') continue;
        if (typeof b.lastOutcomeAtMs !== 'number' || now - b.lastOutcomeAtMs > this.staleAfterMs) continue;
        this.buckets.set(this.key(b.nodeId, b.roleKey), {
          nodeId: b.nodeId,
          roleKey: b.roleKey,
          totalCalls: Number(b.totalCalls) || 0,
          succeededCalls: Number(b.succeededCalls) || 0,
          failedCalls: Number(b.failedCalls) || 0,
          consecutiveFailures: Number(b.consecutiveFailures) || 0,
          emaLatencyMs: typeof b.emaLatencyMs === 'number' ? b.emaLatencyMs : null,
          lastOutcomeAtMs: b.lastOutcomeAtMs,
          circuitOpenUntilMs: typeof b.circuitOpenUntilMs === 'number' ? b.circuitOpenUntilMs : null,
        });
      }
    } catch {
      // Corrupt or unreadable ledger file falls back cleanly to empty state
    }
  }

  private persistToDisk(): void {
    if (!this.storagePath) return;
    let tmpPath: string | null = null;
    try {
      const dir = path.dirname(this.storagePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({ schemaVersion: 1, updatedAt: new Date(this.nowFn()).toISOString(), buckets: this.snapshotAll() }, null, 2);
      tmpPath = `${this.storagePath}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.storagePath);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup errors */ }
      }
      // Best-effort persistence must never disrupt federation routing
    }
  }

  private key(nodeId: string, roleKey: string): string {
    return `${nodeId}::${roleKey}`;
  }

  private recordIntoBucket(
    nodeId: string,
    roleKey: string,
    ok: boolean,
    latencyMs?: number,
    suppressCircuitCallback = false,
  ): boolean {
    const now = this.nowFn();
    const k = this.key(nodeId, roleKey);
    const existing = this.buckets.get(k);
    const resetStale = existing && now - existing.lastOutcomeAtMs > this.staleAfterMs;
    const bucket: NodeQualityBucket = !existing || resetStale
      ? {
          nodeId,
          roleKey,
          totalCalls: 0,
          succeededCalls: 0,
          failedCalls: 0,
          consecutiveFailures: 0,
          emaLatencyMs: null,
          lastOutcomeAtMs: now,
          circuitOpenUntilMs: null,
        }
      : existing;

    const wasOpen = Boolean(bucket.circuitOpenUntilMs && bucket.circuitOpenUntilMs > now);
    bucket.totalCalls += 1;
    bucket.lastOutcomeAtMs = now;
    let newlyOpened = false;
    if (ok) {
      bucket.succeededCalls += 1;
      bucket.consecutiveFailures = 0;
      bucket.circuitOpenUntilMs = null;
    } else {
      bucket.failedCalls += 1;
      bucket.consecutiveFailures += 1;
      if (bucket.consecutiveFailures >= this.failureThreshold) {
        bucket.circuitOpenUntilMs = now + this.cooldownMs;
        if (!wasOpen) newlyOpened = true;
      }
    }
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
      bucket.emaLatencyMs = bucket.emaLatencyMs === null
        ? Math.round(latencyMs)
        : Math.round(bucket.emaLatencyMs * 0.7 + latencyMs * 0.3);
    }
    this.buckets.set(k, bucket);
    if (newlyOpened && !suppressCircuitCallback && bucket.circuitOpenUntilMs) {
      try {
        this.onCircuitOpened?.({
          nodeId,
          roleKey,
          consecutiveFailures: bucket.consecutiveFailures,
          circuitOpenUntilMs: bucket.circuitOpenUntilMs,
        });
      } catch { /* ignore listener errors */ }
    }
    return newlyOpened;
  }

  public recordOutcome(nodeId: string, ok: boolean, options: { roleId?: string | null; latencyMs?: number } = {}): void {
    const cleanNode = nodeId.trim();
    if (!cleanNode) return;
    const nodeOpened = this.recordIntoBucket(cleanNode, '*', ok, options.latencyMs, false);
    if (options.roleId && options.roleId.trim()) {
      // BUG-117: Emit role-specific circuit open when '*' did not already fire in this same call.
      this.recordIntoBucket(cleanNode, options.roleId.trim(), ok, options.latencyMs, nodeOpened);
    }
    this.persistToDisk();
  }

  public getBucket(nodeId: string, roleId?: string | null): NodeQualityBucket | null {
    const now = this.nowFn();
    const roleBucket = roleId ? this.buckets.get(this.key(nodeId, roleId)) : undefined;
    const nodeBucket = this.buckets.get(this.key(nodeId, '*'));
    const pick = roleBucket && now - roleBucket.lastOutcomeAtMs <= this.staleAfterMs
      ? roleBucket
      : (nodeBucket && now - nodeBucket.lastOutcomeAtMs <= this.staleAfterMs ? nodeBucket : null);
    return pick ? { ...pick } : null;
  }

  public evaluate(nodeId: string, roleId?: string | null): NodeQualityEvaluation {
    const now = this.nowFn();
    const nodeBucket = this.buckets.get(this.key(nodeId, '*'));
    const roleBucket = roleId ? this.buckets.get(this.key(nodeId, roleId)) : undefined;

    // Check node-wide or role-specific circuit breaker first
    const nodeOpen = Boolean(nodeBucket?.circuitOpenUntilMs && nodeBucket.circuitOpenUntilMs > now);
    const roleOpen = Boolean(roleBucket?.circuitOpenUntilMs && roleBucket.circuitOpenUntilMs > now);
    if (nodeOpen || roleOpen) {
      return {
        eligible: false,
        reasonCode: 'quality_circuit_open',
        scoreAdjustment: -100,
        successRate: 0,
        emaLatencyMs: (roleBucket ?? nodeBucket)?.emaLatencyMs ?? null,
        circuitOpen: true,
      };
    }

    const active = this.getBucket(nodeId, roleId);
    if (!active || active.totalCalls === 0) {
      return {
        eligible: true,
        reasonCode: 'quality_neutral',
        scoreAdjustment: 0,
        successRate: null,
        emaLatencyMs: null,
        circuitOpen: false,
      };
    }

    const successRate = active.succeededCalls / active.totalCalls;
    // Confidence ramps up to 1.0 by 3+ samples so a single blip doesn't over-penalize
    const confidence = Math.min(1, active.totalCalls / 3);
    // Success rate adjustment: 100% -> +20, 50% -> -10, 0% -> -40 (scaled by confidence)
    const reliabilityDelta = ((successRate - 0.65) / 0.35) * 20 * confidence;
    // Latency adjustment: <=1500ms -> +5, >=15000ms -> -12
    let latencyDelta = 0;
    if (active.emaLatencyMs !== null) {
      if (active.emaLatencyMs <= 1_500) latencyDelta = 5 * confidence;
      else if (active.emaLatencyMs >= 15_000) latencyDelta = -12 * confidence;
      else if (active.emaLatencyMs > 5_000) {
        latencyDelta = -((active.emaLatencyMs - 5_000) / 10_000) * 12 * confidence;
      }
    }
    const consecutivePenalty = active.consecutiveFailures > 0 ? active.consecutiveFailures * 10 : 0;
    const scoreAdjustment = Math.max(-45, Math.min(25, Math.round(reliabilityDelta + latencyDelta - consecutivePenalty)));

    return {
      eligible: true,
      reasonCode: scoreAdjustment >= 0 ? 'quality_healthy' : 'quality_degraded',
      scoreAdjustment,
      successRate: Number(successRate.toFixed(3)),
      emaLatencyMs: active.emaLatencyMs,
      circuitOpen: false,
    };
  }

  public resetNode(nodeId: string): number {
    const clean = nodeId.trim();
    if (!clean) return 0;
    let removed = 0;
    for (const [k, b] of this.buckets.entries()) {
      if (b.nodeId === clean) {
        this.buckets.delete(k);
        removed += 1;
      }
    }
    if (removed > 0) this.persistToDisk();
    return removed;
  }

  public snapshotAll(): NodeQualityBucket[] {
    const now = this.nowFn();
    return Array.from(this.buckets.values())
      .filter((b) => now - b.lastOutcomeAtMs <= this.staleAfterMs)
      .map((b) => ({ ...b }));
  }
}

/**
 * P44.5 / P54.1: Build multi-hop federation loop-guard headers by appending localNodeId
 * onto any incoming `via` chain and incrementing `hop` instead of overwriting.
 */
export function buildFederationMultiHopHeaders(input: {
  localNodeId: string;
  incomingVia?: ReadonlyArray<string> | string | null;
  incomingHop?: number | null;
}): { via: string; hop: number } {
  const rawList = Array.isArray(input.incomingVia)
    ? input.incomingVia
    : typeof input.incomingVia === 'string'
      ? input.incomingVia.split(',')
      : [];
  const chain = rawList.map((s) => s.trim()).filter(Boolean);
  if (chain[chain.length - 1] !== input.localNodeId) {
    chain.push(input.localNodeId);
  }
  const prevHop = typeof input.incomingHop === 'number' && Number.isFinite(input.incomingHop) && input.incomingHop >= 0
    ? Math.floor(input.incomingHop)
    : 0;
  return {
    via: chain.join(', '),
    hop: prevHop + 1,
  };
}
