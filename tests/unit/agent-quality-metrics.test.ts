import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TaskStatus } from '../../dispatcher/core/types.js';
import type { AgentQualityTaskSample } from '../../dispatcher/core/state-store.js';
import {
  AgentQualityReportOptionsSchema,
  buildAgentQualityReport,
} from '../../dispatcher/core/agent-quality-metrics.js';

const NOW = new Date('2026-12-18T00:00:00.000Z');
let sampleSequence = 0;
const options = (overrides: Record<string, unknown> = {}) => AgentQualityReportOptionsSchema.parse({ days: 30, min_sample_size: 5, limit: 1000, ...overrides });

function sample(overrides: Partial<AgentQualityTaskSample> & {
  agentId?: string; version?: string; roleId?: string; roleGroup?: string;
  difficulty?: string; difficultySource?: string; metrics?: Record<string, unknown> | null;
  adapterName?: string; result?: Record<string, unknown> | null;
} = {}): AgentQualityTaskSample {
  const {
    agentId = 'builtin:coding/scout', version = '1.2.0', roleId = 'coding/scout', roleGroup = 'coding',
    difficulty = 'medium', difficultySource = 'caller_declared',
    metrics = { totalMs: 100, queueMs: 10, runtimeMs: 80, promptTokens: 100, completionTokens: 50, cachedTokens: 20, reasoningTokens: 5, modelCalls: 1, toolCalls: 2 },
    adapterName = 'tool_worker', result = null,
    ...row
  } = overrides;
  return {
    runId: `run_quality_${++sampleSequence}`,
    role: roleId,
    status: 'succeeded' as TaskStatus,
    createdAt: '2026-12-17T00:00:00.000Z',
    startedAt: '2026-12-17T00:00:00.010Z',
    finishedAt: '2026-12-17T00:00:00.100Z',
    attempts: 1,
    metricsJson: metrics === null ? null : JSON.stringify(metrics),
    auditJson: JSON.stringify({ adapterName }),
    resultJson: result === null ? null : JSON.stringify(result),
    approvalStatus: null,
    reviewRunId: null,
    routePayloadJson: JSON.stringify({ agentId, agentVersion: version, roleId, roleGroup, difficultyBand: difficulty, difficultySource }),
    ...row,
  };
}

function testerResult(passed: boolean) {
  return {
    passed,
    command: 'npm test -- --runInBand',
    exit_code: passed ? 0 : 1,
    summary: passed ? 'all tests passed' : 'tests failed',
    failed_tests: passed ? [] : [{ name: 'example test', file: 'tests/example.test.ts', error: 'assertion failed' }],
    root_causes: [],
    suggested_fixes: [],
  };
}

describe('P11.5 Agent quality metrics', () => {
  it('groups cohorts by Agent version, canonical Role and caller-declared difficulty, with stable ordering', () => {
    const rows = [
      sample({ agentId: 'z_agent', version: '2.0.0', difficulty: 'high' }),
      sample({ agentId: 'a_agent', version: '1.0.0', difficulty: 'low' }),
      sample({ agentId: 'a_agent', version: '2.0.0', difficulty: 'low' }),
      sample({ agentId: 'legacy_agent', routePayloadJson: JSON.stringify({ agentId: 'legacy_agent', roleId: 'coding/scout', roleGroup: 'coding' }) }),
    ];
    const report = buildAgentQualityReport(rows, options({ min_sample_size: 5 }), false, NOW);
    assert.deepEqual(report.cohorts.map((item) => item.cohort.agent_id), ['a_agent', 'a_agent', 'legacy_agent', 'z_agent']);
    const legacy = report.cohorts.find((item) => item.cohort.agent_id === 'legacy_agent');
    assert.equal(legacy?.cohort.agent_version, 'unknown');
    assert.equal(legacy?.cohort.difficulty_band, 'unclassified');
    assert.equal(legacy?.cohort.difficulty_source, 'unknown');
    const filtered = buildAgentQualityReport(rows, options({ task_class: 'coding', agent_id: 'a_agent' }), false, NOW);
    assert.equal(filtered.cohorts.length, 2);
  });

  it('suppresses rates and percentiles below the configured minimum sample size', () => {
    const report = buildAgentQualityReport(Array.from({ length: 4 }, () => sample()), options({ min_sample_size: 5 }), false, NOW);
    const cohort = report.cohorts[0]!;
    assert.equal(cohort.sample_size, 4);
    assert.equal(cohort.success_rate, null);
    assert.equal(cohort.failure_rate, null);
    assert.equal(cohort.retries.retry_rate, null);
    assert.equal(cohort.latency_ms.total_p50, null);
    assert.equal(cohort.latency_ms.total_p95, null);
    assert.equal(cohort.suppression.rates_suppressed, true);
    assert.equal(cohort.suppression.reason, 'completed_sample_size_below_5');
  });

  it('calculates terminal outcomes, latency percentiles, retries and token/call usage without counting cancellations as completed', () => {
    const rows = [
      sample({ status: 'succeeded', attempts: 1, metrics: { totalMs: 100, queueMs: 10, runtimeMs: 80, promptTokens: 100, completionTokens: 50, cachedTokens: 20, reasoningTokens: 5, modelCalls: 1, toolCalls: 2 } }),
      sample({ status: 'succeeded', attempts: 2, metrics: { totalMs: 200, queueMs: 20, runtimeMs: 160, promptTokens: 200, completionTokens: 80, cachedTokens: 0, reasoningTokens: 10, modelCalls: 2, toolCalls: 1 } }),
      sample({ status: 'succeeded', attempts: 3, metrics: { totalMs: 300, queueMs: 30, runtimeMs: 240, promptTokens: 300, completionTokens: 100, cachedTokens: 5, reasoningTokens: 15, modelCalls: 1, toolCalls: 3 } }),
      sample({ status: 'failed', attempts: 1, metrics: { totalMs: 400, queueMs: 40, runtimeMs: 320, promptTokens: 50, completionTokens: 10, modelCalls: 1, toolCalls: 0 } }),
      sample({ status: 'timed_out', attempts: 1, metrics: { totalMs: 500, queueMs: 50, runtimeMs: 400, promptTokens: 50, completionTokens: 10, modelCalls: 1, toolCalls: 0 } }),
      sample({ status: 'cancelled', attempts: 4, metrics: null }),
    ];
    const report = buildAgentQualityReport(rows, options({ min_sample_size: 5 }), false, NOW);
    const cohort = report.cohorts[0]!;
    assert.equal(cohort.sample_size, 6);
    assert.equal(cohort.completed_tasks, 5);
    assert.deepEqual(cohort.status_counts, { succeeded: 3, failed: 1, timed_out: 1, cancelled: 1 });
    assert.equal(cohort.success_rate, 0.6);
    assert.equal(cohort.failure_rate, 0.4);
    assert.equal(cohort.retries.retried_tasks, 2);
    assert.equal(cohort.retries.retry_attempts, 3);
    assert.equal(cohort.retries.retry_rate, 0.4);
    assert.equal(cohort.latency_ms.total_p50, 200);
    assert.equal(cohort.latency_ms.timestamp_fallback_samples, 1);
    assert.equal(cohort.latency_ms.total_p95, 500);
    assert.equal(cohort.latency_ms.queue_p50, 30);
    assert.equal(cohort.latency_ms.runtime_p95, 400);
    assert.equal(cohort.usage.prompt_tokens, 700);
    assert.equal(cohort.usage.completion_tokens, 250);
    assert.equal(cohort.usage.cached_tokens, 25);
    assert.equal(cohort.usage.model_calls, 6);
    assert.equal(cohort.usage.tool_calls, 6);
  });

  it('counts usage samples only when metrics contain usage evidence', () => {
    const report = buildAgentQualityReport([
      sample({ metrics: null }),
      sample({ metrics: { totalMs: 50 } }),
      sample({ metrics: { promptTokens: 20 } }),
    ], options({ min_sample_size: 5 }), false, NOW);
    assert.equal(report.cohorts[0]?.usage.measured_tasks, 1);
    assert.equal(report.cohorts[0]?.usage.prompt_tokens, 20);
  });

  it('counts test pass evidence only for coding/tester hybrid structured tester results', () => {
    const testerRows = [
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(true) }),
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(true) }),
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(true) }),
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(false) }),
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(false) }),
    ];
    const testerReport = buildAgentQualityReport(testerRows, options({ min_sample_size: 5 }), false, NOW);
    assert.equal(testerReport.cohorts[0]?.testing.applicable, true);
    assert.equal(testerReport.cohorts[0]?.testing.test_runs, 5);
    assert.equal(testerReport.cohorts[0]?.testing.passed_runs, 3);
    assert.equal(testerReport.cohorts[0]?.testing.failed_runs, 2);
    assert.equal(testerReport.cohorts[0]?.testing.pass_rate, 0.6);

    const wrongAdapter = buildAgentQualityReport([
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'tool_worker', result: testerResult(true) }),
    ], options(), false, NOW);
    assert.equal(wrongAdapter.cohorts[0]?.testing.test_runs, 0);
    assert.equal(wrongAdapter.cohorts[0]?.testing.pass_rate, null);

    const nonTester = buildAgentQualityReport([
      sample({ roleId: 'coding/scout', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: testerResult(true) }),
    ], options(), false, NOW);
    assert.equal(nonTester.cohorts[0]?.testing.applicable, false);
    assert.equal(nonTester.cohorts[0]?.testing.pass_rate, null);

    const invalidEvidence = buildAgentQualityReport([
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: { ...testerResult(true), exit_code: 2 } }),
    ], options(), false, NOW);
    assert.equal(invalidEvidence.cohorts[0]?.testing.test_runs, 0);
    assert.equal(invalidEvidence.cohorts[0]?.testing.invalid_evidence, 1);
    assert.equal(invalidEvidence.cohorts[0]?.testing.pass_rate_suppressed, true);
    const unknownFieldEvidence = buildAgentQualityReport([
      sample({ roleId: 'coding/tester', roleGroup: 'coding', adapterName: 'hybrid_two_stage', result: { ...testerResult(true), arbitrary_score: 100 } }),
    ], options(), false, NOW);
    assert.equal(unknownFieldEvidence.cohorts[0]?.testing.test_runs, 0);
    assert.equal(unknownFieldEvidence.cohorts[0]?.testing.invalid_evidence, 1);
  });

  it('labels approvals as patch approvals and suppresses their rate below sample threshold', () => {
    const rows = [
      sample({ approvalStatus: 'approved' }),
      sample({ approvalStatus: 'approved' }),
      sample({ approvalStatus: 'rejected' }),
      sample({ status: 'running', approvalStatus: 'pending_approval' }),
      sample({ approvalStatus: null }),
    ];
    const report = buildAgentQualityReport(rows, options({ min_sample_size: 5 }), false, NOW);
    const cohort = report.cohorts[0]!;
    assert.equal(cohort.completed_tasks, 4, 'non-terminal pending approval does not enter task completion rates');
    assert.deepEqual(cohort.patch_approvals, {
      approved: 2, rejected: 1, pending: 1, reviewed: 3, approval_rate: null, rate_suppressed: true, metric_label: 'patch_approval_only',
    });
    const enough = buildAgentQualityReport([
      sample({ approvalStatus: 'approved' }), sample({ approvalStatus: 'approved' }),
      sample({ approvalStatus: 'rejected' }), sample({ approvalStatus: 'approved' }),
      sample({ approvalStatus: 'rejected' }),
    ], options({ min_sample_size: 5 }), false, NOW);
    assert.equal(enough.cohorts[0]?.patch_approvals.approval_rate, 0.6);
  });

  it('never invents USD/resource costs or rankings and does not expose task content', () => {
    const report = buildAgentQualityReport([
      sample(),
    ], options(), false, NOW);
    const cohort = report.cohorts[0]!;
    assert.deepEqual(cohort.cost_usd, { value: null, status: 'unavailable_no_rate_card' });
    assert.deepEqual(cohort.resource_usage, {
      cpu_seconds: null, gpu_seconds: null, peak_memory_bytes: null, status: 'unavailable_no_task_level_attribution',
    });
    assert.equal(report.ranking, null);
    assert.ok(report.limitations.some((item) => item.includes('caller-declared')));
    assert.ok(report.limitations.some((item) => item.includes('local TaskStore')));
    assert.ok(!JSON.stringify(report).includes('secret-command'));
  });

  it('validates strict report options and makes truncation explicit', () => {
    assert.throws(() => AgentQualityReportOptionsSchema.parse({ min_sample_size: 1 }));
    assert.throws(() => AgentQualityReportOptionsSchema.parse({ unexpected: true }));
    const report = buildAgentQualityReport([sample()], options(), true, NOW);
    assert.equal(report.samples_truncated, true);
    assert.equal(report.scope, 'local_task_store');
  });
});
