import type { TeamExecutionOutcome } from './store/team-repository.js';

export type CrossVendorCheckStatus = 'verified' | 'same_vendor_warning' | 'unknown';

export interface BlindedCandidateMapping {
  label: string;
  teamId: string;
  outcome: TeamExecutionOutcome;
}

export interface BlindedArenaPromptBundle {
  prompt: string;
  candidates: BlindedCandidateMapping[];
  labelToTeamId: Record<string, string>;
  teamIdToLabel: Record<string, string>;
}

export interface ParsedJudgeDecision {
  winnerTeamId: string | null;
  scoresByTeamId: Record<string, number>;
  rationale: string;
}

export interface InterrogateFinding {
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  command: string;
  observedOutput: string;
  expectedBehavior: string;
  rootCause: string;
  location?: string | null;
  reportedBy: string[];
}

export interface InterrogateReport {
  intent: string;
  verifiedFindings: InterrogateFinding[];
  droppedCountsByReviewer: Record<string, number>;
  droppedReasonsByReviewer: Record<string, string[]>;
  totalRawFindings: number;
  totalVerifiedFindings: number;
  totalDroppedFindings: number;
  reviewerCount: number;
  decidedAt: string;
}

const VENDOR_PATTERNS: ReadonlyArray<{ vendor: string; pattern: RegExp }> = [
  // Anthropic Claude and Fable belong to the same vendor family (aligned with pstack).
  { vendor: 'anthropic', pattern: /\b(anthropic|claude|fable|sonnet|opus|haiku)\b/i },
  { vendor: 'google', pattern: /\b(google|gemini|gemma|palm)\b/i },
  { vendor: 'openai', pattern: /\b(openai|gpt-?\d|o1|o3|o4|chatgpt|codex)\b/i },
  { vendor: 'deepseek', pattern: /\bdeepseek\b/i },
  { vendor: 'alibaba', pattern: /\b(qwen|qwq|tongyi)\b/i },
  { vendor: 'meta', pattern: /\bllama\b/i },
  { vendor: 'xai', pattern: /\b(xai|grok)\b/i },
  { vendor: 'mistral', pattern: /\b(mistral|mixtral|codestral)\b/i },
  { vendor: 'moonshot', pattern: /\b(kimi|moonshot)\b/i },
  { vendor: 'zhipu', pattern: /\b(glm|zhipu|chatglm)\b/i },
  { vendor: 'minimax', pattern: /\bminimax\b/i },
];

/**
 * Normalizes a model slug, backend name, or provider hint into a canonical vendor family
 * so cross-vendor judging can detect same-vendor self-preference.
 */
export function inferModelVendor(hint: string | null | undefined): string | null {
  if (!hint || typeof hint !== 'string') return null;
  const trimmed = hint.trim();
  if (!trimmed) return null;
  for (const entry of VENDOR_PATTERNS) {
    if (entry.pattern.test(trimmed)) return entry.vendor;
  }
  return null;
}

export function evaluateCrossVendorJudge(
  judgeHint: string | null | undefined,
  participantHints: ReadonlyArray<string | null | undefined>,
): {
  status: CrossVendorCheckStatus;
  judgeVendor: string | null;
  participantVendors: string[];
} {
  const judgeVendor = inferModelVendor(judgeHint);
  const participantVendors = Array.from(
    new Set(
      participantHints
        .map((h) => inferModelVendor(h))
        .filter((v): v is string => Boolean(v)),
    ),
  ).sort();

  if (!judgeVendor || participantVendors.length === 0) {
    return { status: 'unknown', judgeVendor, participantVendors };
  }
  if (participantVendors.includes(judgeVendor)) {
    return { status: 'same_vendor_warning', judgeVendor, participantVendors };
  }
  return { status: 'verified', judgeVendor, participantVendors };
}

function candidateLabelForIndex(index: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  if (index < alphabet.length) {
    return `Candidate ${alphabet[index]}`;
  }
  return `Candidate ${index + 1}`;
}

/**
 * Builds a strictly blinded Arena judge prompt that strips team names, IDs,
 * coordination modes, and execution durations to prevent identity and speed bias.
 */
export function buildBlindedArenaPrompt(input: {
  taskPrompt: string;
  outcomes: ReadonlyArray<TeamExecutionOutcome>;
  rubric: ReadonlyArray<string>;
  reverseOrder?: boolean;
}): BlindedArenaPromptBundle {
  const ordered = input.reverseOrder ? [...input.outcomes].reverse() : [...input.outcomes];
  const candidates: BlindedCandidateMapping[] = [];
  const labelToTeamId: Record<string, string> = {};
  const teamIdToLabel: Record<string, string> = {};

  for (let i = 0; i < ordered.length; i += 1) {
    const outcome = ordered[i]!;
    const label = candidateLabelForIndex(i);
    candidates.push({ label, teamId: outcome.teamId, outcome });
    labelToTeamId[label] = outcome.teamId;
    teamIdToLabel[outcome.teamId] = label;
  }

  const rubricText =
    input.rubric.length > 0
      ? `\n\nEvaluation Rubric (score each criterion independently; do NOT reward verbosity):\n${input.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')}`
      : '\n\nEvaluation Rubric (score each criterion independently; do NOT reward verbosity):\n1. Correctness & completeness against task requirements\n2. Concrete evidence, edge-case coverage, and actionability\n3. Simplicity, clarity, and maintainability';

  const submissions = candidates
    .map(
      (c) =>
        `### ${c.label}\n${(c.outcome.finalSummary || '(empty output)').slice(0, 4000)}`,
    )
    .join('\n\n');

  const prompt = [
    `You are an impartial Arena Judge comparing ${candidates.length} anonymized competing candidates on the exact same task.${rubricText}`,
    '',
    '## Judging Rules',
    '- Judge strictly on quality against the rubric. Never reward longer text when a shorter answer is equally accurate and complete.',
    '- Refer to candidates ONLY by their anonymized label (e.g., "Candidate A").',
    '',
    '## Task',
    input.taskPrompt,
    '',
    '## Anonymized Candidate Submissions',
    submissions,
    '',
    'Return JSON with { "winner_label": "<Candidate A|...>", "scores": { "<Candidate A>": <0-100> }, "rationale": "<concise criterion-by-criterion comparison explaining why the winning candidate is the best base>" }.',
  ].join('\n');

  return { prompt, candidates, labelToTeamId, teamIdToLabel };
}

function resolveCandidateKeyToTeamId(
  rawKey: string,
  labelToTeamId: Record<string, string>,
  validTeamIds: ReadonlySet<string>,
): string | null {
  const cleaned = rawKey.trim();
  if (!cleaned) return null;
  if (labelToTeamId[cleaned]) return labelToTeamId[cleaned]!;
  // Case-insensitive match on label (e.g. "candidate a" or "A")
  const lower = cleaned.toLowerCase();
  for (const [label, teamId] of Object.entries(labelToTeamId)) {
    if (label.toLowerCase() === lower) return teamId;
    const suffix = label.replace(/^Candidate\s+/i, '').toLowerCase();
    if (suffix === lower) return teamId;
  }
  if (validTeamIds.has(cleaned)) return cleaned;
  return null;
}

/**
 * Parses a judge response supporting both anonymized labels (`winner_label`)
 * and legacy `winner_team_id` payloads for backward compatibility.
 */
export function parseBlindedJudgeResult(
  result: Record<string, unknown> | null | undefined,
  fallbackSummary: string,
  labelToTeamId: Record<string, string>,
  outcomes: ReadonlyArray<TeamExecutionOutcome>,
): ParsedJudgeDecision | null {
  if (!result || typeof result !== 'object') return null;
  const validTeamIds = new Set(outcomes.map((o) => o.teamId));

  const rawWinner = String(
    result['winner_label'] ??
      result['winnerLabel'] ??
      result['winner_team_id'] ??
      result['winnerTeamId'] ??
      result['winner'] ??
      '',
  ).trim();

  const winnerTeamId = resolveCandidateKeyToTeamId(rawWinner, labelToTeamId, validTeamIds);
  if (!winnerTeamId) return null;

  const rawScores = result['scores'];
  const scoresByTeamId: Record<string, number> = {};
  const mappedScores = new Map<string, number>();

  if (rawScores && typeof rawScores === 'object' && !Array.isArray(rawScores)) {
    for (const [k, v] of Object.entries(rawScores as Record<string, unknown>)) {
      const tid = resolveCandidateKeyToTeamId(k, labelToTeamId, validTeamIds);
      const n = Number(v);
      if (tid && Number.isFinite(n)) {
        mappedScores.set(tid, Math.max(0, Math.min(100, Math.round(n))));
      }
    }
  }

  for (const o of outcomes) {
    if (mappedScores.has(o.teamId)) {
      scoresByTeamId[o.teamId] = mappedScores.get(o.teamId)!;
    } else {
      scoresByTeamId[o.teamId] = o.teamId === winnerTeamId ? 90 : 70;
    }
  }

  const rationale =
    typeof result['rationale'] === 'string' && result['rationale'].trim()
      ? result['rationale'].trim()
      : fallbackSummary;

  return { winnerTeamId, scoresByTeamId, rationale };
}

/**
 * Deterministic fallback scoring without verbosity/length bias (P48.1).
 * Rewards execution completion, member pass rate, and structured output presence
 * rather than raw character length.
 */
export function scoreArenaOutcomeDeterministically(outcome: TeamExecutionOutcome): number {
  const totalMembers = Math.max(1, outcome.memberResults.length);
  const succeededMembers = outcome.memberResults.filter((m) => m.status === 'succeeded').length;
  const statusBase = outcome.status === 'succeeded' ? 65 : outcome.status === 'partial' ? 40 : 0;
  const memberPassScore = Math.round((succeededMembers / totalMembers) * 25);
  const hasStructuredEvidence =
    outcome.finalOutput !== null && Object.keys(outcome.finalOutput).length > 0 ? 10 : 0;
  return Math.min(100, statusBase + memberPassScore + hasStructuredEvidence);
}

/**
 * Builds a Pick+Graft synthesis prompt (inspired by pstack Arena Phase E)
 * that grafts concrete strengths from non-winning candidates into the winning base
 * without mechanical copy-paste bloat.
 */
export function buildArenaGraftPrompt(input: {
  taskPrompt: string;
  baseOutcome: TeamExecutionOutcome;
  losingOutcomes: ReadonlyArray<TeamExecutionOutcome>;
  judgeRationale: string;
}): string {
  const losersText = input.losingOutcomes
    .map(
      (o, idx) =>
        `### Alternative ${idx + 1}\n${(o.finalSummary || '(empty)').slice(0, 3000)}`,
    )
    .join('\n\n');

  return [
    'You are performing Arena Phase E (Pick + Graft) synthesis.',
    'Keep the selected Base solution as the single coherent architecture and mental model.',
    'Inspect the alternative solutions strictly for 1-2 high-value edge cases, invariants, or improvements that the Base missed, and fold them in cleanly from first principles.',
    'Do NOT mechanically concatenate answers or bloat the solution.',
    '',
    '## Original Task',
    input.taskPrompt,
    '',
    '## Judge Rationale for Base',
    input.judgeRationale,
    '',
    '## Selected Base Solution',
    (input.baseOutcome.finalSummary || '(empty)').slice(0, 4000),
    '',
    '## Alternative Solutions (mine for selective grafts only)',
    losersText,
    '',
    'Return JSON with { "summary": "<coherent synthesized final answer>", "grafted_points": ["<specific point folded in and why>"], "rejected_points": ["<alternative idea intentionally skipped and why>"] }.',
  ].join('\n');
}

/**
 * Builds an adversarial Interrogate brief (inspired by pstack /interrogate).
 * Forces reviewers to prove every finding with an actual command + observed output.
 */
export function buildInterrogatePrompt(input: {
  intent: string;
  targetDescription: string;
  rubric?: ReadonlyArray<string>;
}): string {
  const focusBlock =
    input.rubric && input.rubric.length > 0
      ? `\n\n## Focus Areas\n${input.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')}`
      : '';

  return [
    'You are an adversarial Interrogate reviewer. Your job is to BREAK this change or design.',
    'STRICT EVIDENCE RULE: A finding survives ONLY if you prove it by running a command, test, or repro script against the real artifact.',
    'Leave out anything you did not run (style nitpicks, speculative risks, naming preferences). Zero findings is a completely valid result.',
    '',
    '## Stated Intent',
    input.intent,
    '',
    '## Scope / Target Under Review',
    input.targetDescription,
    focusBlock,
    '',
    'Return JSON with:',
    '{ "findings": [ { "title": "<short title>", "severity": "critical|high|medium|low", "command": "<exact command executed>", "observed_output": "<actual failing output>", "expected_behavior": "<what the intent requires>", "root_cause": "<concise root cause>", "location": "<optional file:line>" } ] }',
    'If no defect was proven by an actual run, return { "findings": [] }.',
  ]
    .filter(Boolean)
    .join('\n');
}

function normalizeSeverity(raw: unknown): InterrogateFinding['severity'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'medium' || s === 'low') return s;
  return 'medium';
}

function normalizeRootCauseKey(finding: { rootCause: string; location?: string | null; title: string }): string {
  const loc = (finding.location ?? '').trim().toLowerCase();
  const rc = finding.rootCause.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const title = finding.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${loc}|${rc || title}`;
}

/**
 * Filters raw findings from multiple adversarial reviewers:
 * - Drops any finding lacking an actual command, observed output, or expected behavior.
 * - Deduplicates findings sharing the same root cause / location across reviewers.
 */
export function filterAndMergeInterrogateFindings(input: {
  intent: string;
  submissions: ReadonlyArray<{
    reviewerId: string;
    rawFindings: ReadonlyArray<Record<string, unknown>>;
  }>;
  decidedAt?: string;
}): InterrogateReport {
  const droppedCountsByReviewer: Record<string, number> = {};
  const droppedReasonsByReviewer: Record<string, string[]> = {};
  const merged = new Map<string, InterrogateFinding>();
  let totalRawFindings = 0;
  let totalDroppedFindings = 0;

  const severityRank: Record<InterrogateFinding['severity'], number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
  };

  for (const sub of input.submissions) {
    droppedCountsByReviewer[sub.reviewerId] = 0;
    droppedReasonsByReviewer[sub.reviewerId] = [];

    for (const raw of sub.rawFindings) {
      totalRawFindings += 1;
      const title = String(raw['title'] ?? '').trim();
      const command = String(raw['command'] ?? '').trim();
      const observedOutput = String(raw['observed_output'] ?? raw['observedOutput'] ?? '').trim();
      const expectedBehavior = String(
        raw['expected_behavior'] ?? raw['expectedBehavior'] ?? raw['breaks_intent'] ?? '',
      ).trim();
      const rootCause = String(raw['root_cause'] ?? raw['rootCause'] ?? title).trim();
      const locationRaw = raw['location'];
      const location =
        typeof locationRaw === 'string' && locationRaw.trim() ? locationRaw.trim() : null;

      const missing: string[] = [];
      if (!title) missing.push('title');
      if (!command) missing.push('command');
      if (!observedOutput) missing.push('observed_output');
      if (!expectedBehavior) missing.push('expected_behavior');

      if (missing.length > 0) {
        totalDroppedFindings += 1;
        droppedCountsByReviewer[sub.reviewerId]! += 1;
        droppedReasonsByReviewer[sub.reviewerId]!.push(
          `${title || '(untitled)'}: missing ${missing.join(', ')}`,
        );
        continue;
      }

      const candidate: InterrogateFinding = {
        title,
        severity: normalizeSeverity(raw['severity']),
        command,
        observedOutput,
        expectedBehavior,
        rootCause,
        location,
        reportedBy: [sub.reviewerId],
      };

      const key = normalizeRootCauseKey(candidate);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, candidate);
      } else {
        if (!existing.reportedBy.includes(sub.reviewerId)) {
          existing.reportedBy.push(sub.reviewerId);
        }
        if (severityRank[candidate.severity] > severityRank[existing.severity]) {
          existing.severity = candidate.severity;
        }
      }
    }
  }

  const verifiedFindings = Array.from(merged.values()).sort(
    (a, b) =>
      severityRank[b.severity] - severityRank[a.severity] ||
      b.reportedBy.length - a.reportedBy.length ||
      a.title.localeCompare(b.title),
  );

  return {
    intent: input.intent,
    verifiedFindings,
    droppedCountsByReviewer,
    droppedReasonsByReviewer,
    totalRawFindings,
    totalVerifiedFindings: verifiedFindings.length,
    totalDroppedFindings,
    reviewerCount: input.submissions.length,
    decidedAt: input.decidedAt ?? new Date().toISOString(),
  };
}
