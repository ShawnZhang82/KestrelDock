import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { runDeliverableVerification, type DeliverableVerificationReport } from './deliverable-verifiers.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type { AgentChatMessageRecord } from './state-store.js';

const EVAL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

export const GoldenEvalAssertionsSchema = z.object({
  mustContain: z.array(z.string().min(1).max(300)).max(20).optional(),
  mustNotContain: z.array(z.string().min(1).max(300)).max(20).optional(),
  deterministicVerify: z.boolean().optional(),
  maxLatencyMs: z.number().int().positive().max(3_600_000).optional(),
  maxTokens: z.number().int().positive().max(2_000_000).optional(),
});

export const GoldenEvalCaseSchema = z.object({
  caseId: z.string().regex(EVAL_ID_RE),
  title: z.string().min(1).max(160),
  prompt: z.string().min(1).max(8_000),
  targetKind: z.enum(['agent', 'team']).default('agent'),
  targetId: z.string().min(1).max(120),
  workspaceFixture: z.string().max(400).optional(),
  assertions: GoldenEvalAssertionsSchema.default({}),
  tags: z.array(z.string().min(1).max(40)).max(10).default([]),
  capturedFromThreadId: z.string().max(120).optional(),
  createdAt: z.string().optional(),
});

export const GoldenEvalSuiteSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  suiteId: z.string().regex(EVAL_ID_RE),
  name: z.string().min(1).max(140),
  description: z.string().max(600).default(''),
  cases: z.array(GoldenEvalCaseSchema).max(100).default([]),
  updatedAt: z.string().optional(),
});

export type GoldenEvalCaseV1 = z.infer<typeof GoldenEvalCaseSchema>;
export type GoldenEvalSuiteV1 = z.infer<typeof GoldenEvalSuiteSchema>;

export interface GoldenEvalActualOutput {
  outputText: string;
  durationMs: number;
  tokensUsed?: number;
  workspaceDir?: string | null;
  targetRelPaths?: string[];
  status?: string;
}

export interface GoldenEvalCaseResult {
  caseId: string;
  passed: boolean;
  score: number;
  durationMs: number;
  tokensUsed: number;
  failures: string[];
  verification?: DeliverableVerificationReport;
}

export interface GoldenEvalRunReport {
  runId: string;
  suiteId: string;
  label: string;
  recordedAt: string;
  totalCases: number;
  passedCases: number;
  passRate: number;
  avgScore: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTokens: number;
  results: GoldenEvalCaseResult[];
}

export interface GoldenEvalComparisonReport {
  baselineLabel: string;
  candidateLabel: string;
  passRateDelta: number;
  avgScoreDelta: number;
  avgLatencyMsDelta: number;
  avgTokensDelta: number;
  improvements: string[];
  regressions: string[];
  verdict: 'improved' | 'regressed' | 'neutral';
}

export function evaluateGoldenCase(
  evalCase: GoldenEvalCaseV1,
  actual: GoldenEvalActualOutput,
): GoldenEvalCaseResult {
  const failures: string[] = [];
  const text = actual.outputText ?? '';
  const tokensUsed = typeof actual.tokensUsed === 'number' && Number.isFinite(actual.tokensUsed) ? Math.max(0, Math.round(actual.tokensUsed)) : 0;
  const durationMs = Number.isFinite(actual.durationMs) ? Math.max(0, Math.round(actual.durationMs)) : 0;

  if (actual.status && actual.status !== 'succeeded') {
    failures.push(`status_not_succeeded:${actual.status}`);
  }
  for (const needle of evalCase.assertions.mustContain ?? []) {
    if (!text.toLowerCase().includes(needle.toLowerCase())) {
      failures.push(`missing_expected_text:${needle.slice(0, 60)}`);
    }
  }
  for (const forbidden of evalCase.assertions.mustNotContain ?? []) {
    if (text.toLowerCase().includes(forbidden.toLowerCase())) {
      failures.push(`matched_forbidden_text:${forbidden.slice(0, 60)}`);
    }
  }
  if (evalCase.assertions.maxLatencyMs !== undefined && durationMs > evalCase.assertions.maxLatencyMs) {
    failures.push(`latency_exceeded:${durationMs}ms>${evalCase.assertions.maxLatencyMs}ms`);
  }
  if (evalCase.assertions.maxTokens !== undefined && tokensUsed > evalCase.assertions.maxTokens) {
    failures.push(`tokens_exceeded:${tokensUsed}>${evalCase.assertions.maxTokens}`);
  }

  let verification: DeliverableVerificationReport | undefined;
  if (evalCase.assertions.deterministicVerify !== false) {
    verification = runDeliverableVerification({
      workspaceDir: actual.workspaceDir ?? null,
      targetRelPaths: actual.targetRelPaths ?? [],
      reportText: text,
      checkProjectContract: false,
    });
    if (!verification.ok) {
      failures.push(`deterministic_verification_failed:${verification.blockingCount}_blocking`);
    }
  }

  const passed = failures.length === 0;
  const totalChecks = Math.max(
    1,
    (evalCase.assertions.mustContain?.length ?? 0)
      + (evalCase.assertions.mustNotContain?.length ?? 0)
      + (evalCase.assertions.maxLatencyMs ? 1 : 0)
      + (evalCase.assertions.maxTokens ? 1 : 0)
      + 1,
  );
  const score = passed ? 100 : Math.max(0, Math.round(((totalChecks - Math.min(totalChecks, failures.length)) / totalChecks) * 100));

  return {
    caseId: evalCase.caseId,
    passed,
    score,
    durationMs,
    tokensUsed,
    failures,
    ...(verification ? { verification } : {}),
  };
}

export async function runGoldenEvalSuite(
  suite: GoldenEvalSuiteV1,
  runner: (evalCase: GoldenEvalCaseV1) => Promise<GoldenEvalActualOutput>,
  label = 'candidate',
): Promise<GoldenEvalRunReport> {
  const results: GoldenEvalCaseResult[] = [];
  for (const c of suite.cases) {
    const out = await runner(c);
    results.push(evaluateGoldenCase(c, out));
  }
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;
  const durations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const p95Idx = durations.length > 0 ? Math.min(durations.length - 1, Math.floor(durations.length * 0.95)) : 0;
  return {
    runId: `eval_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    suiteId: suite.suiteId,
    label,
    recordedAt: new Date().toISOString(),
    totalCases,
    passedCases,
    passRate: totalCases > 0 ? Number((passedCases / totalCases).toFixed(4)) : 0,
    avgScore: totalCases > 0 ? Number((results.reduce((s, r) => s + r.score, 0) / totalCases).toFixed(2)) : 0,
    avgLatencyMs: totalCases > 0 ? Math.round(results.reduce((s, r) => s + r.durationMs, 0) / totalCases) : 0,
    p95LatencyMs: durations[p95Idx] ?? 0,
    avgTokens: totalCases > 0 ? Math.round(results.reduce((s, r) => s + r.tokensUsed, 0) / totalCases) : 0,
    results,
  };
}

export function compareGoldenEvalRuns(
  baseline: GoldenEvalRunReport,
  candidate: GoldenEvalRunReport,
): GoldenEvalComparisonReport {
  const baseById = new Map(baseline.results.map((r) => [r.caseId, r]));
  const improvements: string[] = [];
  const regressions: string[] = [];
  for (const cur of candidate.results) {
    const prev = baseById.get(cur.caseId);
    if (!prev) continue;
    if (!prev.passed && cur.passed) improvements.push(cur.caseId);
    else if (prev.passed && !cur.passed) regressions.push(cur.caseId);
    else if (cur.score >= prev.score + 10) improvements.push(cur.caseId);
    else if (cur.score <= prev.score - 10) regressions.push(cur.caseId);
  }
  const passRateDelta = Number((candidate.passRate - baseline.passRate).toFixed(4));
  const avgScoreDelta = Number((candidate.avgScore - baseline.avgScore).toFixed(2));
  const avgLatencyMsDelta = candidate.avgLatencyMs - baseline.avgLatencyMs;
  const avgTokensDelta = candidate.avgTokens - baseline.avgTokens;
  let verdict: GoldenEvalComparisonReport['verdict'] = 'neutral';
  if (regressions.length > 0 || passRateDelta < -0.01 || avgScoreDelta < -3) verdict = 'regressed';
  else if (improvements.length > 0 || passRateDelta > 0.01 || avgScoreDelta > 3) verdict = 'improved';
  return {
    baselineLabel: baseline.label,
    candidateLabel: candidate.label,
    passRateDelta,
    avgScoreDelta,
    avgLatencyMsDelta,
    avgTokensDelta,
    improvements,
    regressions,
    verdict,
  };
}

export function captureGoldenEvalCaseFromThread(input: {
  threadId: string;
  messages: ReadonlyArray<AgentChatMessageRecord>;
  caseId?: string;
  title?: string;
  mustContain?: string[];
}): GoldenEvalCaseV1 {
  const firstUser = input.messages.find((m) => m.senderRole === 'user' && m.content.trim());
  if (!firstUser) throw new Error('Thread has no user prompt to capture as an eval case');
  const rawCaseId = input.caseId?.trim() || `case_${input.threadId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}`;
  const caseId = EVAL_ID_RE.test(rawCaseId) ? rawCaseId : `case_${randomUUID().slice(0, 8)}`;
  const targetKind = firstUser.targetKind === 'team' ? 'team' : 'agent';
  return GoldenEvalCaseSchema.parse({
    caseId,
    title: redactSensitiveText((input.title?.trim() || firstUser.content.trim()).slice(0, 100)),
    prompt: redactSensitiveText(firstUser.content.trim()).slice(0, 8_000),
    targetKind,
    targetId: firstUser.targetId || 'general-assistant',
    assertions: {
      deterministicVerify: true,
      ...(input.mustContain && input.mustContain.length > 0 ? { mustContain: input.mustContain.slice(0, 10) } : {}),
    },
    tags: [targetKind],
    capturedFromThreadId: input.threadId,
    createdAt: new Date().toISOString(),
  });
}

const SAFE_TENANT_DIR_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function resolveTenantEvalSegment(tenantScope: string): string {
  const clean = tenantScope.trim();
  if (SAFE_TENANT_DIR_RE.test(clean) && !clean.includes('..')) {
    return clean;
  }
  return `t_${createHash('sha256').update(clean).digest('hex').slice(0, 24)}`;
}

export class GoldenEvalStore {
  private readonly dir: string;

  constructor(userDataDir: string, tenantScope?: string | null) {
    const baseDir = path.resolve(userDataDir, 'evals');
    const cleanTenant = typeof tenantScope === 'string' ? tenantScope.trim() : '';
    this.dir = cleanTenant
      ? path.resolve(baseDir, 'tenants', resolveTenantEvalSegment(cleanTenant))
      : baseDir;
  }

  private resolveSuitePath(suiteId: string): string {
    if (!EVAL_ID_RE.test(suiteId)) {
      throw new Error(`Invalid eval suiteId '${suiteId}'`);
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const realRoot = fs.realpathSync(this.dir);
    const target = path.resolve(realRoot, `${suiteId}.json`);
    if (path.dirname(target) !== realRoot) {
      throw new Error('Eval suite path escapes evals directory');
    }
    return target;
  }

  public listSuites(): GoldenEvalSuiteV1[] {
    if (!fs.existsSync(this.dir)) return [];
    const out: GoldenEvalSuiteV1[] = [];
    for (const file of fs.readdirSync(this.dir).sort()) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(this.dir, file);
      try {
        if (!fs.statSync(fullPath).isFile()) continue;
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        out.push(GoldenEvalSuiteSchema.parse(raw));
      } catch { /* skip corrupt files */ }
    }
    return out;
  }

  public getSuite(suiteId: string): GoldenEvalSuiteV1 | null {
    const filePath = this.resolveSuitePath(suiteId);
    if (!fs.existsSync(filePath)) return null;
    if (!fs.statSync(filePath).isFile()) return null;
    return GoldenEvalSuiteSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  }

  public saveSuite(input: unknown): GoldenEvalSuiteV1 {
    const parsed = GoldenEvalSuiteSchema.parse(input);
    const saved: GoldenEvalSuiteV1 = {
      ...parsed,
      updatedAt: new Date().toISOString(),
    };
    const filePath = this.resolveSuitePath(saved.suiteId);
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(saved, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return saved;
  }

  private resolveRunsDir(suiteId: string): string {
    if (!EVAL_ID_RE.test(suiteId)) {
      throw new Error(`Invalid eval suiteId '${suiteId}'`);
    }
    const runsBase = path.resolve(this.dir, 'runs', suiteId);
    fs.mkdirSync(runsBase, { recursive: true });
    const realRoot = fs.realpathSync(this.dir);
    const realRunsBase = fs.realpathSync(runsBase);
    if (!realRunsBase.startsWith(realRoot + path.sep)) {
      throw new Error('Eval runs directory escapes evals directory');
    }
    return realRunsBase;
  }

  public saveRunReport(report: GoldenEvalRunReport): GoldenEvalRunReport {
    const runsDir = this.resolveRunsDir(report.suiteId);
    const safeRunId = report.runId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || `eval_${Date.now()}`;
    const filePath = path.resolve(runsDir, `${safeRunId}.json`);
    if (path.dirname(filePath) !== runsDir) {
      throw new Error('Eval run report path escapes runs directory');
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return report;
  }

  public listRunReports(suiteId: string, limit = 20): GoldenEvalRunReport[] {
    if (!EVAL_ID_RE.test(suiteId)) return [];
    const runsDir = path.resolve(this.dir, 'runs', suiteId);
    if (!fs.existsSync(runsDir)) return [];
    const cap = Math.min(100, Math.max(1, Math.floor(limit)));
    const out: GoldenEvalRunReport[] = [];
    for (const file of fs.readdirSync(runsDir)) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(runsDir, file);
      try {
        if (!fs.statSync(fullPath).isFile()) continue;
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as GoldenEvalRunReport;
        if (parsed && typeof parsed.runId === 'string' && Array.isArray(parsed.results)) {
          out.push(parsed);
        }
      } catch { /* skip corrupt report */ }
    }
    out.sort((a, b) => String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')));
    return out.slice(0, cap);
  }
}
