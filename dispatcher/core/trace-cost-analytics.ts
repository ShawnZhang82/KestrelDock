import type { AgentChatMessageRecord } from './state-store.js';

export type TraceSpanCategory = 'llm' | 'tool' | 'mcp' | 'remote' | 'queue' | 'other';

export interface TraceTimelineSpan {
  id: string;
  category: TraceSpanCategory;
  label: string;
  startMs: number;
  durationMs: number;
  offsetPct: number;
  widthPct: number;
}

export interface TaskTraceTimeline {
  runId: string;
  totalMs: number;
  byCategoryMs: Record<TraceSpanCategory, number>;
  spans: TraceTimelineSpan[];
}

export interface ReworkCostLedger {
  threadId: string;
  totalTokens: number;
  reworkTokens: number;
  reworkWasteRatio: number;
  reworkBubbles: number;
  earlyStoppedTurns: number;
  steeringCount: number;
  verifiedPasses: number;
  verifiedFailures: number;
  byStageCount: Record<string, number>;
}

function classifyEventCategory(eventType: string): TraceSpanCategory {
  const t = eventType.toLowerCase();
  if (t.includes('mcp')) return 'mcp';
  if (t.includes('tool') || t.includes('pi_tool') || t.includes('acp_tool')) return 'tool';
  if (t.includes('think') || t.includes('model') || t.includes('llm') || t.includes('inference')) return 'llm';
  if (t.includes('remote') || t.includes('federat')) return 'remote';
  if (t.includes('queue') || t.includes('created') || t.includes('dispatched')) return 'queue';
  return 'other';
}

function extractEventLabel(eventType: string, payload?: Record<string, unknown>): string {
  if (!payload) return eventType;
  const server = typeof payload['server'] === 'string' ? payload['server'] : '';
  const tool = typeof payload['tool'] === 'string' ? payload['tool'] : (typeof payload['title'] === 'string' ? payload['title'] : '');
  if (server && tool) return `${server}/${tool}`;
  if (tool) return tool;
  if (typeof payload['status'] === 'string') return `${eventType}:${payload['status']}`;
  return eventType;
}

/**
 * P55.3: Build a compact flamegraph-style Trace Timeline from task audit events.
 */
export function buildTaskTraceTimeline(input: {
  runId: string;
  events: ReadonlyArray<{ id?: number; ts?: string; eventType?: string; payload?: Record<string, unknown> }>;
  createdAt?: string | null;
  finishedAt?: string | null;
}): TaskTraceTimeline {
  const byCategoryMs: Record<TraceSpanCategory, number> = {
    llm: 0,
    tool: 0,
    mcp: 0,
    remote: 0,
    queue: 0,
    other: 0,
  };
  const points = input.events
    .map((ev, idx) => ({
      idx,
      tsMs: ev.ts ? Date.parse(ev.ts) : Number.NaN,
      eventType: String(ev.eventType ?? 'event'),
      payload: ev.payload,
    }))
    .filter((p) => Number.isFinite(p.tsMs))
    .sort((a, b) => a.tsMs - b.tsMs);

  const createdMs = input.createdAt ? Date.parse(input.createdAt) : Number.NaN;
  const finishedMs = input.finishedAt ? Date.parse(input.finishedAt) : Number.NaN;
  const originMs = Number.isFinite(createdMs)
    ? createdMs
    : (points[0]?.tsMs ?? 0);
  const endMs = Number.isFinite(finishedMs)
    ? Math.max(originMs, finishedMs)
    : Math.max(originMs, points[points.length - 1]?.tsMs ?? originMs);
  const totalMs = Math.max(1, endMs - originMs);

  const spans: TraceTimelineSpan[] = [];
  for (let i = 0; i < points.length && spans.length < 60; i += 1) {
    const cur = points[i]!;
    const nextMs = i + 1 < points.length ? points[i + 1]!.tsMs : endMs;
    const durationMs = Math.max(1, nextMs - cur.tsMs);
    const category = classifyEventCategory(cur.eventType);
    byCategoryMs[category] += durationMs;
    const offsetPct = Math.min(100, Math.max(0, Number((((cur.tsMs - originMs) / totalMs) * 100).toFixed(2))));
    const widthPct = Math.min(100 - offsetPct, Math.max(1, Number(((durationMs / totalMs) * 100).toFixed(2))));
    spans.push({
      id: `sp_${i + 1}`,
      category,
      label: extractEventLabel(cur.eventType, cur.payload),
      startMs: cur.tsMs - originMs,
      durationMs,
      offsetPct,
      widthPct,
    });
  }

  return {
    runId: input.runId,
    totalMs: endMs - originMs,
    byCategoryMs,
    spans,
  };
}

/**
 * P55.3: Compute Rework Waste Ratio and token/stage cost ledger for a chat/group thread.
 */
export function computeReworkCostLedger(input: {
  threadId: string;
  messages: ReadonlyArray<AgentChatMessageRecord>;
  taskTokensByRunId?: ReadonlyMap<string, number>;
}): ReworkCostLedger {
  let runTokensSum = 0;
  let turnBudgetTokensSum = 0;
  let reworkTokens = 0;
  let reworkBubbles = 0;
  let earlyStoppedTurns = 0;
  let steeringCount = 0;
  let verifiedPasses = 0;
  let verifiedFailures = 0;
  const byStageCount: Record<string, number> = {};
  const seenTurnBudgets = new Set<string>();
  const countedRuns = new Set<string>();

  for (const m of input.messages) {
    const meta = (m.metadata ?? {}) as Record<string, unknown>;
    const stage = typeof meta['stage'] === 'string' ? meta['stage'] : m.senderRole;
    byStageCount[stage] = (byStageCount[stage] ?? 0) + 1;

    if (stage === 'steering') steeringCount += 1;
    const isRework = stage === 'rework' || meta['reworkForVerification'] === true;
    if (isRework) reworkBubbles += 1;

    const runId = typeof meta['taskRunId'] === 'string' ? meta['taskRunId'] : '';
    if (runId && !countedRuns.has(runId)) {
      countedRuns.add(runId);
      const tok = input.taskTokensByRunId?.get(runId) ?? 0;
      if (tok > 0) {
        runTokensSum += tok;
        if (isRework) reworkTokens += tok;
      }
    }

    const turnId = typeof meta['groupTurnId'] === 'string' ? meta['groupTurnId'] : '';
    const tb = meta['turnBudget'] as Record<string, unknown> | undefined;
    if (tb && typeof tb === 'object' && (!turnId || !seenTurnBudgets.has(turnId))) {
      if (turnId) seenTurnBudgets.add(turnId);
      if (tb['earlyStopped'] === true) earlyStoppedTurns += 1;
      const tbTokens = typeof tb['tokensUsed'] === 'number' && Number.isFinite(tb['tokensUsed']) && tb['tokensUsed'] > 0
        ? tb['tokensUsed']
        : 0;
      turnBudgetTokensSum += tbTokens;
    }

    const dv = meta['deliverableVerification'] as Record<string, unknown> | undefined;
    if (dv && typeof dv === 'object') {
      if (dv['ok'] === false) verifiedFailures += 1;
      else verifiedPasses += 1;
    }
  }

  const totalTokens = Math.max(runTokensSum, turnBudgetTokensSum);

  const reworkWasteRatio = totalTokens > 0
    ? Number(Math.min(1, reworkTokens / totalTokens).toFixed(4))
    : 0;

  return {
    threadId: input.threadId,
    totalTokens,
    reworkTokens,
    reworkWasteRatio,
    reworkBubbles,
    earlyStoppedTurns,
    steeringCount,
    verifiedPasses,
    verifiedFailures,
    byStageCount,
  };
}
