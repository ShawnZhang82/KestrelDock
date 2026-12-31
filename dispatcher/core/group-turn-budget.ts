import type { ReasoningMode } from './types.js';

export interface GroupTurnBudgetConfig {
  maxWallClockMs: number;
  maxTotalTokens: number;
  earlyStopOnConvergence: boolean;
}

export interface GroupTurnBudgetSnapshot {
  elapsedMs: number;
  tokensUsed: number;
  maxWallClockMs: number;
  maxTotalTokens: number;
  remainingWallRatio: number;
  remainingTokenRatio: number;
  earlyStopped: boolean;
  earlyStopReason: string | null;
}

export const DEFAULT_GROUP_MAX_WALL_CLOCK_MS = 20 * 60_000; // 20 minutes
export const DEFAULT_GROUP_MAX_TOTAL_TOKENS = 180_000;
const MIN_WALL_CLOCK_MS = 10_000;
const MAX_WALL_CLOCK_MS = 2 * 60 * 60_000;
const MIN_TOTAL_TOKENS = 2_000;
const MAX_TOTAL_TOKENS = 2_000_000;

export function normalizeGroupTurnBudgetConfig(raw?: {
  maxWallClockMs?: number | null;
  maxTotalTokens?: number | null;
  earlyStopOnConvergence?: boolean | null;
}): GroupTurnBudgetConfig {
  const rawMs = typeof raw?.maxWallClockMs === 'number' && Number.isFinite(raw.maxWallClockMs)
    ? Math.round(raw.maxWallClockMs)
    : DEFAULT_GROUP_MAX_WALL_CLOCK_MS;
  const rawTok = typeof raw?.maxTotalTokens === 'number' && Number.isFinite(raw.maxTotalTokens)
    ? Math.round(raw.maxTotalTokens)
    : DEFAULT_GROUP_MAX_TOTAL_TOKENS;
  return {
    maxWallClockMs: Math.min(MAX_WALL_CLOCK_MS, Math.max(MIN_WALL_CLOCK_MS, rawMs)),
    maxTotalTokens: Math.min(MAX_TOTAL_TOKENS, Math.max(MIN_TOTAL_TOKENS, rawTok)),
    earlyStopOnConvergence: raw?.earlyStopOnConvergence !== false,
  };
}

export class GroupTurnBudgetTracker {
  private readonly startedAtMs: number;
  private readonly config: GroupTurnBudgetConfig;
  private readonly nowFn: () => number;
  private tokensUsed = 0;
  private earlyStopped = false;
  private earlyStopReason: string | null = null;

  constructor(config?: Partial<GroupTurnBudgetConfig>, nowFn: () => number = () => Date.now()) {
    this.config = normalizeGroupTurnBudgetConfig(config);
    this.nowFn = nowFn;
    this.startedAtMs = nowFn();
  }

  public recordTokens(tokens: number | null | undefined): void {
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
      this.tokensUsed += Math.round(tokens);
    }
  }

  public shouldEarlyStopDiscussion(reserveFraction = 0.3): { stop: boolean; reason: string | null } {
    const snap = this.snapshot();
    if (snap.remainingWallRatio <= reserveFraction) {
      return {
        stop: true,
        reason: `耗时预算剩余 ${Math.max(0, Math.round(snap.remainingWallRatio * 100))}%（已用 ${Math.round(snap.elapsedMs / 1000)}s / 上限 ${Math.round(snap.maxWallClockMs / 1000)}s），提前收敛进入交付阶段`,
      };
    }
    if (snap.remainingTokenRatio <= reserveFraction) {
      return {
        stop: true,
        reason: `Token 预算剩余 ${Math.max(0, Math.round(snap.remainingTokenRatio * 100))}%（已用 ${snap.tokensUsed} / 上限 ${snap.maxTotalTokens}），提前收敛进入交付阶段`,
      };
    }
    return { stop: false, reason: null };
  }

  public isExhausted(): { exhausted: boolean; reason: string | null } {
    const snap = this.snapshot();
    if (snap.elapsedMs >= snap.maxWallClockMs) {
      return {
        exhausted: true,
        reason: `已达本轮群聊时间预算上限（${Math.round(snap.maxWallClockMs / 1000)}s）`,
      };
    }
    if (snap.tokensUsed >= snap.maxTotalTokens) {
      return {
        exhausted: true,
        reason: `已达本轮群聊 Token 预算上限（${snap.maxTotalTokens}）`,
      };
    }
    return { exhausted: false, reason: null };
  }

  public markEarlyStopped(reason: string): void {
    if (!this.earlyStopped) {
      this.earlyStopped = true;
      this.earlyStopReason = reason;
    }
  }

  public get earlyStopOnConvergence(): boolean {
    return this.config.earlyStopOnConvergence;
  }

  public snapshot(): GroupTurnBudgetSnapshot {
    const elapsedMs = Math.max(0, this.nowFn() - this.startedAtMs);
    const remainingWallRatio = Math.max(0, (this.config.maxWallClockMs - elapsedMs) / this.config.maxWallClockMs);
    const remainingTokenRatio = Math.max(0, (this.config.maxTotalTokens - this.tokensUsed) / this.config.maxTotalTokens);
    return {
      elapsedMs,
      tokensUsed: this.tokensUsed,
      maxWallClockMs: this.config.maxWallClockMs,
      maxTotalTokens: this.config.maxTotalTokens,
      remainingWallRatio,
      remainingTokenRatio,
      earlyStopped: this.earlyStopped,
      earlyStopReason: this.earlyStopReason,
    };
  }
}

function tokenizeForConvergence(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[`*_#>\-\[\]().,!?:;'"，。！？：；（）【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(' ')) {
    if (!part) continue;
    if (/^[a-z0-9_]+$/.test(part)) {
      if (part.length >= 2) tokens.add(part);
    } else {
      // CJK character bigrams give stable deterministic overlap without external segmenters
      if (part.length <= 2) {
        tokens.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

export function assessDiscussionConvergence(input: {
  prevSpeeches: ReadonlyArray<string>;
  currentSpeeches: ReadonlyArray<string>;
  openIssues?: string | null;
}): { converged: boolean; similarity: number; reason: string | null } {
  const prevCombined = input.prevSpeeches.join('\n').trim();
  const curCombined = input.currentSpeeches.join('\n').trim();
  if (!prevCombined || !curCombined) {
    return { converged: false, similarity: 0, reason: null };
  }
  const a = tokenizeForConvergence(prevCombined);
  const b = tokenizeForConvergence(curCombined);
  if (a.size === 0 || b.size === 0) {
    return { converged: false, similarity: 0, reason: null };
  }
  let inter = 0;
  for (const tok of b) {
    if (a.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  const similarity = union > 0 ? inter / union : 0;
  const noOpenIssues = !input.openIssues || !input.openIssues.trim() || /^(?:无|none|n\/a|无剩余分歧)$/i.test(input.openIssues.trim());
  const allExplicitNoDispute = input.currentSpeeches.length > 0
    && input.currentSpeeches.every((s) => /无剩余分歧|无实质分歧|已达成一致|no remaining disagreements/i.test(s));

  if (allExplicitNoDispute && noOpenIssues) {
    return {
      converged: true,
      similarity,
      reason: '全体成员均明确表示无剩余分歧，自动提前收敛',
    };
  }
  if (similarity >= 0.68 && noOpenIssues) {
    return {
      converged: true,
      similarity,
      reason: `连续两轮讨论观点高度重叠（重合度 ${Math.round(similarity * 100)}%）且无新增开放分歧，自动提前收敛`,
    };
  }
  return { converged: false, similarity, reason: null };
}

/**
 * Deterministic reasoning-mode escalation ladder for rework rounds (P52.2).
 * Round 1+ rework boosts reasoning depth to 'high' so the agent invests more
 * verification effort rather than repeating the same shallow mistake.
 */
export function resolveReworkEscalatedReasoningMode(reworkRound: number): ReasoningMode | undefined {
  if (!Number.isInteger(reworkRound) || reworkRound <= 0) return undefined;
  return 'high';
}
