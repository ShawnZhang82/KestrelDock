import { z } from 'zod';
import type { AgentQualityTaskSample } from './state-store.js';

const TASK_CLASS_RE = /^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/;

export const AgentQualityReportOptionsSchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
  agent_id: z.string().trim().min(1).max(128).optional(),
  task_class: z.string().regex(TASK_CLASS_RE).optional(),
  difficulty_band: z.enum(['low', 'medium', 'high', 'unclassified']).optional(),
  min_sample_size: z.number().int().min(5).max(100).default(10),
  limit: z.number().int().min(100).max(5000).default(2000),
}).strict();

export type AgentQualityDifficultyBand = 'low' | 'medium' | 'high' | 'unclassified';
export type AgentQualityReportOptions = z.infer<typeof AgentQualityReportOptionsSchema>;

export interface AgentQualityCohortReport {
  cohort: {
    agent_id: string;
    agent_version: string;
    role_id: string;
    role_group: string;
    difficulty_band: AgentQualityDifficultyBand;
    difficulty_source: 'caller_declared' | 'not_provided' | 'unknown';
  };
  sample_size: number;
  completed_tasks: number;
  status_counts: { succeeded: number; failed: number; timed_out: number; cancelled: number };
  success_rate: number | null;
  failure_rate: number | null;
  latency_ms: {
    metric_samples: number;
    timestamp_fallback_samples: number;
    total_p50: number | null;
    total_p95: number | null;
    queue_samples: number;
    queue_p50: number | null;
    queue_p95: number | null;
    runtime_samples: number;
    runtime_p50: number | null;
    runtime_p95: number | null;
  };
  retries: { retried_tasks: number; retry_attempts: number; retry_rate: number | null };
  usage: {
    measured_tasks: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    reasoning_tokens: number;
    model_calls: number;
    tool_calls: number;
  };
  testing: {
    applicable: boolean;
    evidence_source: 'schemas/tester-result.json' | null;
    test_runs: number;
    passed_runs: number;
    failed_runs: number;
    pass_rate: number | null;
    pass_rate_suppressed: boolean;
    invalid_evidence: number;
  };
  patch_approvals: {
    approved: number;
    rejected: number;
    pending: number;
    reviewed: number;
    approval_rate: number | null;
    rate_suppressed: boolean;
    metric_label: 'patch_approval_only';
  };
  cost_usd: { value: null; status: 'unavailable_no_rate_card' };
  resource_usage: {
    cpu_seconds: null;
    gpu_seconds: null;
    peak_memory_bytes: null;
    status: 'unavailable_no_task_level_attribution';
  };
  suppression: {
    minimum_sample_size: number;
    rates_suppressed: boolean;
    success_failure_rates_suppressed: boolean;
    quantiles_suppressed: boolean;
    reason: string | null;
  };
}

export interface AgentQualityReport {
  schema_version: 1;
  generated_at: string;
  window: { days: number; since: string; until: string };
  scope: 'local_task_store';
  minimum_sample_size: number;
  requested_limit: number;
  scanned_agent_tasks: number;
  included_terminal_tasks: number;
  samples_truncated: boolean;
  cohorts: AgentQualityCohortReport[];
  evidence_sources: string[];
  limitations: string[];
  ranking: null;
}

interface RouteSnapshot {
  agentId: string;
  agentVersion: string;
  roleId: string;
  roleGroup: string;
  difficultyBand: AgentQualityDifficultyBand;
  difficultySource: 'caller_declared' | 'not_provided' | 'unknown';
}

interface ParsedMetrics {
  totalMs?: number;
  queueMs?: number;
  runtimeMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  modelCalls?: number;
  toolCalls?: number;
}

function parseJsonRecord(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function finiteNonNegative(record: Record<string, unknown> | null, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseRouteSnapshot(sample: AgentQualityTaskSample): RouteSnapshot | null {
  const route = parseJsonRecord(sample.routePayloadJson);
  if (typeof route?.['agentId'] !== 'string' || !route['agentId']) return null;
  const roleId = typeof route['roleId'] === 'string' && route['roleId']
    ? route['roleId']
    : sample.role;
  const roleGroup = typeof route['roleGroup'] === 'string' && route['roleGroup']
    ? route['roleGroup']
    : roleId.split('/')[0] ?? 'unknown';
  const rawDifficulty = route['difficultyBand'];
  const difficultyBand: AgentQualityDifficultyBand =
    rawDifficulty === 'low' || rawDifficulty === 'medium' || rawDifficulty === 'high'
      ? rawDifficulty
      : 'unclassified';
  const difficultySource: RouteSnapshot['difficultySource'] =
    route['difficultySource'] === 'caller_declared' || route['difficultySource'] === 'not_provided'
      ? route['difficultySource']
      : 'unknown';
  return {
    agentId: route['agentId'],
    agentVersion: typeof route['agentVersion'] === 'string' && route['agentVersion']
      ? route['agentVersion']
      : 'unknown',
    roleId,
    roleGroup,
    difficultyBand,
    difficultySource,
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? null;
}

const TesterResultSchema = z.object({
  passed: z.boolean(),
  command: z.string().min(1),
  exit_code: z.number().int(),
  summary: z.string().min(1),
  failed_tests: z.array(z.object({
    name: z.string().min(1),
    file: z.string().nullable().optional(),
    error: z.string().min(1),
  }).strict()),
  root_causes: z.array(z.object({
    path: z.string().min(1),
    line_start: z.number().int().min(1).nullable().optional(),
    line_end: z.number().int().min(1).nullable().optional(),
    explanation: z.string().min(1),
  }).strict()),
  suggested_fixes: z.array(z.string().min(1)),
}).strict();

function validTesterResult(value: Record<string, unknown> | null): { passed: boolean } | null {
  const parsed = TesterResultSchema.safeParse(value);
  if (!parsed.success || parsed.data.passed !== (parsed.data.exit_code === 0)) return null;
  return { passed: parsed.data.passed };
}

export function buildAgentQualityReport(
  samples: AgentQualityTaskSample[],
  options: AgentQualityReportOptions,
  samplesTruncated: boolean,
  generatedAt = new Date(),
): AgentQualityReport {
  const sinceDate = new Date(generatedAt.getTime() - options.days * 24 * 60 * 60 * 1000);
  const groups = new Map<string, { route: RouteSnapshot; samples: AgentQualityTaskSample[] }>();
  let scannedAgentTasks = 0;

  for (const sample of samples) {
    const route = parseRouteSnapshot(sample);
    if (!route) continue;
    scannedAgentTasks += 1;
    if (options.agent_id && route.agentId !== options.agent_id) continue;
    if (options.task_class && route.roleId !== options.task_class && route.roleGroup !== options.task_class) continue;
    if (options.difficulty_band && route.difficultyBand !== options.difficulty_band) continue;
    const key = JSON.stringify([
      route.agentId, route.agentVersion, route.roleId, route.roleGroup,
      route.difficultyBand, route.difficultySource,
    ]);
    const group = groups.get(key) ?? { route, samples: [] };
    group.samples.push(sample);
    groups.set(key, group);
  }

  const cohorts: AgentQualityCohortReport[] = [];
  let includedTerminalTasks = 0;
  for (const { route, samples: groupSamples } of groups.values()) {
    const terminalSamples = groupSamples.filter((sample) =>
      sample.status === 'succeeded' || sample.status === 'failed' ||
      sample.status === 'timed_out' || sample.status === 'cancelled',
    );
    const succeeded = terminalSamples.filter((sample) => sample.status === 'succeeded').length;
    const failed = terminalSamples.filter((sample) => sample.status === 'failed').length;
    const timedOut = terminalSamples.filter((sample) => sample.status === 'timed_out').length;
    const cancelled = terminalSamples.filter((sample) => sample.status === 'cancelled').length;
    const completedTasks = succeeded + failed + timedOut;
    includedTerminalTasks += terminalSamples.length;

    const totalLatencies: number[] = [];
    const queueLatencies: number[] = [];
    const runtimeLatencies: number[] = [];
    let metricLatencySamples = 0;
    let timestampFallbackSamples = 0;
    let usageSamples = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    let modelCalls = 0;
    let toolCalls = 0;
    let retriedTasks = 0;
    let retryAttempts = 0;
    let testerRuns = 0;
    let passedRuns = 0;
    let failedRuns = 0;
    let invalidTesterEvidence = 0;
    let patchApproved = 0;
    let patchRejected = 0;
    let patchPending = 0;

    for (const sample of terminalSamples) {
      if (sample.status !== 'cancelled' && sample.attempts > 1) {
        retriedTasks += 1;
        retryAttempts += sample.attempts - 1;
      }
      const metrics = parseJsonRecord(sample.metricsJson);
      const totalMs = finiteNonNegative(metrics, 'totalMs');
      if (totalMs !== undefined) {
        totalLatencies.push(totalMs);
        metricLatencySamples += 1;
      } else if (sample.finishedAt) {
        const elapsed = Date.parse(sample.finishedAt) - Date.parse(sample.createdAt);
        if (Number.isFinite(elapsed) && elapsed >= 0) {
          totalLatencies.push(elapsed);
          timestampFallbackSamples += 1;
        }
      }
      const queueMs = finiteNonNegative(metrics, 'queueMs');
      if (queueMs !== undefined) queueLatencies.push(queueMs);
      const runtimeMs = finiteNonNegative(metrics, 'runtimeMs');
      if (runtimeMs !== undefined) runtimeLatencies.push(runtimeMs);
      const usageFields = ['promptTokens', 'completionTokens', 'cachedTokens', 'reasoningTokens', 'modelCalls', 'toolCalls'];
      if (usageFields.some((field) => finiteNonNegative(metrics, field) !== undefined)) usageSamples += 1;
      promptTokens += finiteNonNegative(metrics, 'promptTokens') ?? 0;
      completionTokens += finiteNonNegative(metrics, 'completionTokens') ?? 0;
      cachedTokens += finiteNonNegative(metrics, 'cachedTokens') ?? 0;
      reasoningTokens += finiteNonNegative(metrics, 'reasoningTokens') ?? 0;
      modelCalls += finiteNonNegative(metrics, 'modelCalls') ?? 0;
      toolCalls += finiteNonNegative(metrics, 'toolCalls') ?? 0;
      if (route.roleId === 'coding/tester') {
        const audit = parseJsonRecord(sample.auditJson);
        if (audit?.['adapterName'] === 'hybrid_two_stage') {
          const tester = validTesterResult(parseJsonRecord(sample.resultJson));
          if (tester) {
            testerRuns += 1;
            if (tester.passed) passedRuns += 1;
            else failedRuns += 1;
          } else if (sample.resultJson) {
            invalidTesterEvidence += 1;
          }
        }
      }
    }

    // Patch approval lifecycle is independent of task terminal status.
    for (const sample of groupSamples) {
      if (sample.approvalStatus === 'approved') patchApproved += 1;
      else if (sample.approvalStatus === 'rejected') patchRejected += 1;
      else if (sample.approvalStatus === 'pending_approval') patchPending += 1;
    }

    const sufficient = completedTasks >= options.min_sample_size;
    const testSufficient = testerRuns >= options.min_sample_size;
    const reviewedPatches = patchApproved + patchRejected;
    const patchRateSufficient = reviewedPatches >= options.min_sample_size;
    const quantilesSufficient = totalLatencies.length >= options.min_sample_size;
    const suppressionReason = sufficient ? null : `completed_sample_size_below_${options.min_sample_size}`;
    cohorts.push({
      cohort: {
        agent_id: route.agentId,
        agent_version: route.agentVersion,
        role_id: route.roleId,
        role_group: route.roleGroup,
        difficulty_band: route.difficultyBand,
        difficulty_source: route.difficultySource,
      },
      sample_size: terminalSamples.length,
      completed_tasks: completedTasks,
      status_counts: { succeeded, failed, timed_out: timedOut, cancelled },
      success_rate: sufficient ? succeeded / completedTasks : null,
      failure_rate: sufficient ? (failed + timedOut) / completedTasks : null,
      latency_ms: {
        metric_samples: metricLatencySamples,
        timestamp_fallback_samples: timestampFallbackSamples,
        total_p50: quantilesSufficient ? percentile(totalLatencies, 0.50) : null,
        total_p95: quantilesSufficient ? percentile(totalLatencies, 0.95) : null,
        queue_samples: queueLatencies.length,
        queue_p50: queueLatencies.length >= options.min_sample_size ? percentile(queueLatencies, 0.50) : null,
        queue_p95: queueLatencies.length >= options.min_sample_size ? percentile(queueLatencies, 0.95) : null,
        runtime_samples: runtimeLatencies.length,
        runtime_p50: runtimeLatencies.length >= options.min_sample_size ? percentile(runtimeLatencies, 0.50) : null,
        runtime_p95: runtimeLatencies.length >= options.min_sample_size ? percentile(runtimeLatencies, 0.95) : null,
      },
      retries: {
        retried_tasks: retriedTasks,
        retry_attempts: retryAttempts,
        retry_rate: sufficient ? retriedTasks / completedTasks : null,
      },
      usage: {
        measured_tasks: usageSamples,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cached_tokens: cachedTokens,
        reasoning_tokens: reasoningTokens,
        model_calls: modelCalls,
        tool_calls: toolCalls,
      },
      testing: {
        applicable: route.roleId === 'coding/tester',
        evidence_source: route.roleId === 'coding/tester' ? 'schemas/tester-result.json' : null,
        test_runs: testerRuns,
        passed_runs: passedRuns,
        failed_runs: failedRuns,
        pass_rate: route.roleId === 'coding/tester' && testSufficient ? passedRuns / testerRuns : null,
        pass_rate_suppressed: route.roleId === 'coding/tester' && !testSufficient,
        invalid_evidence: invalidTesterEvidence,
      },
      patch_approvals: {
        approved: patchApproved,
        rejected: patchRejected,
        pending: patchPending,
        reviewed: reviewedPatches,
        approval_rate: patchRateSufficient ? patchApproved / reviewedPatches : null,
        rate_suppressed: !patchRateSufficient,
        metric_label: 'patch_approval_only',
      },
      cost_usd: { value: null, status: 'unavailable_no_rate_card' },
      resource_usage: {
        cpu_seconds: null,
        gpu_seconds: null,
        peak_memory_bytes: null,
        status: 'unavailable_no_task_level_attribution',
      },
      suppression: {
        minimum_sample_size: options.min_sample_size,
        rates_suppressed: !sufficient,
        success_failure_rates_suppressed: !sufficient,
        quantiles_suppressed: !quantilesSufficient,
        reason: suppressionReason,
      },
    });
  }

  cohorts.sort((a, b) =>
    a.cohort.agent_id.localeCompare(b.cohort.agent_id) ||
    a.cohort.agent_version.localeCompare(b.cohort.agent_version) ||
    a.cohort.role_id.localeCompare(b.cohort.role_id) ||
    a.cohort.difficulty_band.localeCompare(b.cohort.difficulty_band) ||
    a.cohort.difficulty_source.localeCompare(b.cohort.difficulty_source),
  );

  return {
    schema_version: 1,
    generated_at: generatedAt.toISOString(),
    window: { days: options.days, since: sinceDate.toISOString(), until: generatedAt.toISOString() },
    scope: 'local_task_store',
    minimum_sample_size: options.min_sample_size,
    requested_limit: options.limit,
    scanned_agent_tasks: scannedAgentTasks,
    included_terminal_tasks: includedTerminalTasks,
    samples_truncated: samplesTruncated,
    cohorts,
    evidence_sources: [
      'agent_route_selected append-only audit event (Agent identity/version, canonical Role and caller-declared difficulty)',
      'task status and timestamps from the local SQLite task store',
      'TaskMetrics JSON (latency, token and call counts)',
      'schemas/tester-result.json, only for coding/tester with hybrid_two_stage adapter',
      'patch approval fields (approved/rejected/pending_approval), not a general review score',
    ],
    limitations: [
      'Difficulty bands are caller-declared; KestrelDock does not infer task difficulty from task text.',
      'Scope is the local TaskStore. Remote Worker tasks not persisted in this Hub store are not included.',
      'USD cost is unavailable because no model/provider rate card is configured; token counts are not currency estimates.',
      'CPU/GPU time and peak memory are unavailable because there is no task-level resource attribution.',
      'Test pass rate is reported only for structured coding/tester results validated against schemas/tester-result.json; other task success is not a test pass.',
      'Success/failure rates and latency percentiles are suppressed until the configured minimum sample size is met.',
    ],
    ranking: null,
  };
}
