export interface DecisionTrailEntry {
  ts: string;
  runId: string;
  phase: string;
  decision: string;
  why: string;
  evidenceRef: string;
  result: string;
  actorId?: string | null;
  supersedesIndex?: number | null;
  relaxedGate?: boolean;
  countersignedBy?: string | null;
}

export type DecisionTrailAttentionCode =
  | 'missing_evidence'
  | 'unverified_claim'
  | 'gate_relaxation_without_countersign'
  | 'repeated_premise_failure';

export interface DecisionTrailAttentionFlag {
  code: DecisionTrailAttentionCode;
  severity: 'high' | 'medium' | 'low';
  entryIndex: number;
  phase: string;
  message: string;
}

export interface RuntimeAuditEventLike {
  ts?: string;
  eventType?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

const TSV_HEADER = 'ts\tphase\tdecision\twhy\tevidence\tresult';
const FORMULA_PREFIX_RE = /^[=+\-@]/;
const VERIFICATION_CLAIM_RE =
  /\b(pass|passed|green|verified|tests?\s+(?:ok|pass|passed|green)|pixel-diff\s+0|all\s+checks?\s+passed)\b/i;
const FAILURE_RESULT_RE = /\b(fail|failed|error|reverted|blocked|rejected|timed_out|timeout)\b/i;

/**
 * Sanitizes a TSV cell to stay single-line and immune to spreadsheet formula injection
 * (prefixing leading =, +, -, @ with a single quote, aligned with pstack show-me-your-work).
 */
export function sanitizeTsvCell(raw: string | null | undefined): string {
  const singleLine = String(raw ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!singleLine) return '';
  return FORMULA_PREFIX_RE.test(singleLine) ? `'${singleLine}` : singleLine;
}

export function formatDecisionTrailTsv(entries: ReadonlyArray<DecisionTrailEntry>): string {
  const lines = [TSV_HEADER];
  for (const e of entries) {
    lines.push(
      [
        sanitizeTsvCell(e.ts),
        sanitizeTsvCell(e.phase),
        sanitizeTsvCell(e.decision),
        sanitizeTsvCell(e.why),
        sanitizeTsvCell(e.evidenceRef),
        sanitizeTsvCell(e.result),
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function parseDecisionTrailTsv(
  tsv: string,
  defaultRunId = '',
): DecisionTrailEntry[] {
  const rawLines = tsv
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return [];

  const startIdx = rawLines[0]!.toLowerCase().startsWith('ts\tphase\t') ? 1 : 0;
  const entries: DecisionTrailEntry[] = [];
  for (let i = startIdx; i < rawLines.length; i += 1) {
    const cols = rawLines[i]!.split('\t');
    entries.push({
      ts: cols[0] ?? '',
      runId: defaultRunId,
      phase: cols[1] ?? '',
      decision: cols[2] ?? '',
      why: cols[3] ?? '',
      evidenceRef: cols[4] ?? '',
      result: cols[5] ?? '',
    });
  }
  return entries;
}

function hasSupportingRuntimeEvent(
  entry: DecisionTrailEntry,
  events: ReadonlyArray<RuntimeAuditEventLike>,
): boolean {
  if (events.length === 0) return false;
  const phaseLower = entry.phase.trim().toLowerCase();
  const evidenceLower = entry.evidenceRef.trim().toLowerCase();

  for (const ev of events) {
    const kind = String(ev.eventType ?? ev.type ?? '').toLowerCase();
    const payloadStr = ev.payload ? JSON.stringify(ev.payload).toLowerCase() : '';
    const isVerificationSignal =
      kind.includes('succeeded') ||
      kind.includes('completed') ||
      kind.includes('verified') ||
      kind.includes('artifact') ||
      kind.includes('tool') ||
      kind.includes('gate_passed');

    if (!isVerificationSignal) continue;
    if (evidenceLower && payloadStr.includes(evidenceLower)) return true;
    if (phaseLower && payloadStr.includes(phaseLower)) return true;
  }
  return false;
}

/**
 * Cross-checks an append-only decision trail against real runtime events to surface
 * high-signal Attention flags before human approval or delivery (P48.2).
 */
export function auditDecisionTrailAgainstEvents(
  entries: ReadonlyArray<DecisionTrailEntry>,
  events: ReadonlyArray<RuntimeAuditEventLike>,
): DecisionTrailAttentionFlag[] {
  const flags: DecisionTrailAttentionFlag[] = [];
  const consecutiveFailuresByPhase = new Map<string, number>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const phase = entry.phase.trim() || 'unknown';
    const isStart = phase.toLowerCase() === 'start';

    if (!isStart && !entry.evidenceRef.trim()) {
      flags.push({
        code: 'missing_evidence',
        severity: 'medium',
        entryIndex: i,
        phase,
        message: `Decision in phase '${phase}' has no evidence pointer (commit, run_id, artifact, or output reference).`,
      });
    }

    if (entry.relaxedGate) {
      const countersigner = entry.countersignedBy?.trim() ?? '';
      const actor = entry.actorId?.trim() ?? '';
      if (!countersigner || (actor && countersigner === actor)) {
        flags.push({
          code: 'gate_relaxation_without_countersign',
          severity: 'high',
          entryIndex: i,
          phase,
          message: `Gate relaxation in phase '${phase}' lacks an independent countersignature from a different reviewer.`,
        });
      }
    }

    const claimsVerification =
      !isStart &&
      (VERIFICATION_CLAIM_RE.test(entry.result) || VERIFICATION_CLAIM_RE.test(entry.decision));
    if (claimsVerification && !hasSupportingRuntimeEvent(entry, events)) {
      flags.push({
        code: 'unverified_claim',
        severity: 'high',
        entryIndex: i,
        phase,
        message: `Phase '${phase}' claims verification success ('${entry.result || entry.decision}') with no matching execution/artifact event in the runtime trail.`,
      });
    }

    if (!isStart && FAILURE_RESULT_RE.test(entry.result)) {
      const count = (consecutiveFailuresByPhase.get(phase) ?? 0) + 1;
      consecutiveFailuresByPhase.set(phase, count);
      if (count >= 2) {
        flags.push({
          code: 'repeated_premise_failure',
          severity: 'medium',
          entryIndex: i,
          phase,
          message: `Phase '${phase}' failed ${count} consecutive times — challenge and test the underlying premise before retrying.`,
        });
      }
    } else if (!isStart) {
      consecutiveFailuresByPhase.set(phase, 0);
    }
  }

  return flags;
}

/**
 * Derives a compact, auditable Decision Trail directly from a workflow run's stage states
 * and persisted workflow events for inclusion in approval contexts.
 */
export function buildDecisionTrailFromWorkflowRun(input: {
  runId: string;
  stages: Record<
    string,
    {
      nodeId: string;
      kind: string;
      status: string;
      taskRunId?: string | null;
      attempts?: number;
      summary?: string | null;
      startedAt?: string | null;
      finishedAt?: string | null;
      qualityGateResult?: {
        gateId?: string;
        outcome?: string;
        blockingReasons?: readonly string[];
      } | null;
    }
  >;
  events: ReadonlyArray<RuntimeAuditEventLike>;
}): {
  trail: DecisionTrailEntry[];
  attentionFlags: DecisionTrailAttentionFlag[];
} {
  const trail: DecisionTrailEntry[] = [];

  for (const [stageId, st] of Object.entries(input.stages)) {
    if (st.status === 'pending') continue;
    const ts = st.finishedAt ?? st.startedAt ?? new Date().toISOString();
    const evidenceRef = st.taskRunId ? `task:${st.taskRunId}` : `stage:${stageId}`;
    const summary = (st.summary ?? '').trim();
    const attempts = st.attempts ?? 1;

    if (attempts >= 2 && (st.status === 'failed' || st.status === 'awaiting_approval')) {
      trail.push({
        ts,
        runId: input.runId,
        phase: stageId,
        decision: `Prior attempt(s) on '${stageId}' did not converge`,
        why: `Stage '${stageId}' (${st.kind}) retried ${attempts} times`,
        evidenceRef,
        result: 'failed',
      });
    }

    trail.push({
      ts,
      runId: input.runId,
      phase: stageId,
      decision: summary || `Stage '${stageId}' (${st.kind}) reached ${st.status}`,
      why:
        st.qualityGateResult && st.qualityGateResult.blockingReasons?.length
          ? `Gate '${st.qualityGateResult.gateId ?? stageId}': ${st.qualityGateResult.blockingReasons.join('; ')}`
          : `Workflow stage execution (${st.kind}, attempts=${attempts})`,
      evidenceRef,
      result: st.status,
    });
  }

  const attentionFlags = auditDecisionTrailAgainstEvents(trail, input.events);
  return { trail, attentionFlags };
}
