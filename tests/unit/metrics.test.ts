import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { METRIC_DEFINITIONS, taskMetricsToSamples, validateMetricSample } from '../../dispatcher/core/metrics.js';
import type { MetricSampleV1 } from '../../dispatcher/core/types.js';

describe('versioned metrics contract', () => {
  const base: MetricSampleV1 = {
    schemaVersion: 1,
    name: 'task.prompt_tokens',
    kind: 'counter',
    value: 128,
    unit: 'tokens',
    subject: { kind: 'task', id: 'run_metric_test_01' },
    sampledAt: '2026-12-19T08:00:00.000+08:00',
    source: 'worker_adapter',
    confidence: 'measured',
    attribution: 'direct',
    context: { nodeId: 'kdk-hub', runId: 'run_metric_test_01', traceId: 'trace-metric-test-001' },
  };

  it('defines metric contracts across every required subject dimension', () => {
    const subjectKinds = new Set(Object.values(METRIC_DEFINITIONS).map((item) => item.subjectKind));
    assert.deepEqual(subjectKinds, new Set([
      'task', 'agent', 'workflow', 'workflow_node', 'worker', 'tool', 'node', 'queue', 'backend', 'artifact',
    ]));
    assert.ok(Object.keys(METRIC_DEFINITIONS).every((name) => /^[a-z][a-z0-9_.]+$/.test(name)));
  });

  it('accepts an attributed task usage sample and strips unrecognized fields', () => {
    const parsed = validateMetricSample({ ...base, secretPayload: 'must-not-survive' });
    assert.deepEqual(parsed, base);
    assert.ok(!JSON.stringify(parsed).includes('must-not-survive'));
  });

  it('accepts node resource samples with explicit units and freshness', () => {
    const parsed = validateMetricSample({
      ...base,
      name: 'node.memory.free_bytes',
      kind: 'gauge',
      value: 1024,
      unit: 'bytes',
      subject: { kind: 'node', id: 'kdk-hub' },
      source: 'node_probe',
      confidence: 'partial',
      attribution: 'direct',
      freshnessTtlMs: 30_000,
      context: { nodeId: 'kdk-hub' },
    });
    assert.equal(parsed?.unit, 'bytes');
    assert.equal(parsed?.freshnessTtlMs, 30_000);
  });

  it('rejects unknown names, schema versions, sources, and definition mismatches', () => {
    assert.equal(validateMetricSample({ ...base, name: 'task.fabricated_metric' }), null);
    assert.equal(validateMetricSample({ ...base, schemaVersion: 2 }), null);
    assert.equal(validateMetricSample({ ...base, source: 'unknown_source' }), null);
    assert.equal(validateMetricSample({ ...base, kind: 'gauge' }), null);
    assert.equal(validateMetricSample({ ...base, unit: 'milliseconds' }), null);
    assert.equal(validateMetricSample({ ...base, subject: { kind: 'agent', id: 'agent-1' } }), null);
  });

  it('rejects non-finite values, negative counters and invalid percent/ratio bounds', () => {
    assert.equal(validateMetricSample({ ...base, value: Number.NaN }), null);
    assert.equal(validateMetricSample({ ...base, value: Number.POSITIVE_INFINITY }), null);
    assert.equal(validateMetricSample({ ...base, value: -1 }), null);
    const percent = { ...base, name: 'node.memory.used_percent', kind: 'gauge', unit: 'percent', subject: { kind: 'node', id: 'kdk-hub' } };
    assert.equal(validateMetricSample({ ...percent, value: 101 }), null);
    const ratio = { ...base, name: 'task.cache_hit_ratio', kind: 'gauge', unit: 'ratio' };
    assert.equal(validateMetricSample({ ...ratio, value: 1.1 }), null);
  });

  it('projects only directly attributable task, Agent and Workflow samples', () => {
    const samples = taskMetricsToSamples({
      queueMs: 0, prepareMs: 4, runtimeMs: 80, validateMs: 2, totalMs: 90,
      turns: 2, toolCalls: 1, modelCalls: 3, promptTokens: 100, completionTokens: 25,
      cachedTokens: 20, reasoningTokens: 5, cacheHitRatio: 0.2, ttftMs: 70, tokPerSec: 30,
    }, {
      runId: 'run_metrics_projection_1', nodeId: 'kdk-hub', roleId: 'general/researcher',
      traceId: 'trace-metrics-projection-1', parentRunId: 'run_parent_001',
      agentId: 'builtin:research-agent', workflowId: 'wf_release_01', workflowNodeId: 'build',
    }, '2026-12-19T00:00:00.000Z');
    const find = (name: string) => samples.find((sample) => sample.name === name);
    assert.equal(find('task.queue_wait_ms')?.value, 0);
    assert.equal(find('task.prompt_tokens')?.value, 100);
    assert.equal(find('task.model_calls')?.attribution, 'aggregate');
    assert.equal(find('task.cache_hit_ratio')?.confidence, 'derived');
    assert.equal(find('agent.execution_count')?.subject.id, 'builtin:research-agent');
    assert.equal(find('workflow_node.execution_count')?.subject.id, 'wf_release_01:build');
    assert.equal(find('task.runtime_ms')?.context?.traceId, 'trace-metrics-projection-1');
    assert.ok(!samples.some((sample) => sample.name.startsWith('tool.') || sample.name.startsWith('backend.')));

    const unknownUsage = taskMetricsToSamples({ turns: 0, toolCalls: 0, modelCalls: 0, promptTokens: 0, cacheHitRatio: 0 }, {
      runId: 'run_metrics_projection_2', roleId: 'tool_runner',
    }, '2026-12-19T00:00:00.000Z');
    assert.ok(!unknownUsage.some((sample) => sample.name.endsWith('_tokens') || sample.name.endsWith('_calls') || sample.name === 'task.cache_hit_ratio'));
    assert.ok(!unknownUsage.some((sample) => sample.name.startsWith('agent.') || sample.name.startsWith('workflow')));
  });

  it('requires a valid sample time, bounded freshness TTL and safe context identifiers', () => {
    assert.equal(validateMetricSample({ ...base, sampledAt: 'yesterday' }), null);
    assert.equal(validateMetricSample({ ...base, freshnessTtlMs: 0 }), null);
    assert.equal(validateMetricSample({ ...base, freshnessTtlMs: 8 * 24 * 60 * 60 * 1000 }), null);
    assert.equal(validateMetricSample({ ...base, context: { traceId: 'contains unsafe whitespace' } }), null);
  });
});
