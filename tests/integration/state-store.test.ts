import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { WorkspaceProvider } from '../../dispatcher/core/types.js';

describe('StateStore (SQLite WAL, artifacts, crash recovery)', () => {
  let tmpDir: string;
  let store: StateStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-store-'));
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  });

  afterEach(async () => {
    store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('persists task transitions, events.jsonl, and result.json cleanly', () => {
    const created = store.createTask({
      runId: 'run_test_1',
      batchId: 'batch_1',
      role: 'scout',
      task: 'Find entry points',
      requestJson: JSON.stringify({ role: 'scout', task: 'Find entry points' }),
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 1,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });

    assert.equal(created.status, 'queued');
    store.transitionStatus('run_test_1', 'preparing', { attempts: 1 });
    store.transitionStatus('run_test_1', 'running');
    store.transitionStatus('run_test_1', 'validating');
    const done = store.transitionStatus('run_test_1', 'succeeded', {
      summary: 'Found entry point',
      result: { summary: 'Found entry point', findings: [], open_questions: [] },
    });

    assert.equal(done?.status, 'succeeded');
    assert.ok(fs.existsSync(path.join(tmpDir, 'runs', 'run_test_1', 'result.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'runs', 'run_test_1', 'events.jsonl')));

    const events = store.getEvents('run_test_1');
    assert.equal(events.length, 6);
    assert.equal(events.at(-1)?.eventType, 'task_outcome');
    assert.equal(events.at(-1)?.payload['outcome'], 'succeeded');
  });

  it('persists immutable audit context on append-only events and cursor-paginates them', () => {
    const auditContext = {
      traceId: 'trace-test-12345678',
      correlationId: 'trace-test-12345678',
      initiator: 'web_api' as const,
      initiatorId: 'local-dashboard',
      originNodeId: 'kdk-hub',
      parentRunId: null,
    };
    const created = store.createTask({
      runId: 'run_audit_context',
      batchId: null,
      role: 'tool_runner',
      task: 'Audit correlation test',
      requestJson: JSON.stringify({ role: 'tool_runner', task: 'Audit correlation test' }),
      affinityKey: 'base:tool_runner:live',
      priority: 0,
      auditContext,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    assert.deepEqual(created.auditContext, auditContext);
    assert.equal(store.getTaskByAuditContext(auditContext)?.runId, 'run_audit_context');
    assert.equal(store.getTaskByAuditContext({ ...auditContext, initiatorId: 'different-authenticated-client' }), null);
    store.appendEvent('run_audit_context', 'dispatch_admitted', { decision: 'allowed', role: 'tool_runner' });
    store.transitionStatus('run_audit_context', 'preparing');
    store.transitionStatus('run_audit_context', 'running');
    store.transitionStatus('run_audit_context', 'succeeded');

    const firstPage = store.getEvents('run_audit_context', 2, 0);
    const secondPage = store.getEvents('run_audit_context', 2, firstPage.at(-1)?.id ?? 0);
    const thirdPage = store.getEvents('run_audit_context', 10, secondPage.at(-1)?.id ?? 0);
    const events = [...firstPage, ...secondPage, ...thirdPage];
    assert.equal(events[0]?.eventType, 'audit_context_established');
    assert.equal(events.at(-1)?.eventType, 'task_outcome');
    assert.equal(events.at(-1)?.payload['outcome'], 'succeeded');
    assert.ok(events.every((event) =>
      JSON.stringify(event.payload['audit_context']) === JSON.stringify(auditContext),
    ));
    assert.equal(new Set(events.map((event) => event.id)).size, events.length);
    assert.ok(events.every((event, index) => index === 0 || event.id > events[index - 1]!.id));
    assert.ok(events.every((event) => typeof event.ts === 'string'));
  });

  it('queries trace events across runs with stable global cursor pagination and excludes legacy events', () => {
    const traceId = 'shared-trace-across-runs-123456';
    const makeTask = (runId: string, taskTraceId = traceId) => store.createTask({
      runId, batchId: null, role: 'tool_runner', task: 'Trace query test', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId: taskTraceId, correlationId: `${runId}-correlation`, initiator: 'web_api' as const,
        initiatorId: 'trace-query-test', originNodeId: 'kdk-hub', parentRunId: null },
    });
    makeTask('run_trace_a');
    store.appendEvent('run_trace_a', 'trace_a_first', { detail: 'a' });
    makeTask('run_trace_b');
    store.appendEvent('run_trace_b', 'trace_b_first', { detail: 'b' });
    makeTask('run_trace_other', 'unrelated-trace-123456');
    store.appendEvent('run_trace_other', 'unrelated_trace', { detail: 'other trace' });
    store.createTask({ runId: 'run_trace_legacy', batchId: null, role: 'tool_runner', task: 'Legacy event',
      requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir });
    store.appendEvent('run_trace_legacy', 'legacy_without_trace', { legacy: true });

    const all: ReturnType<typeof store.getTraceEvents> = [];
    let afterId = 0;
    while (true) {
      const page = store.getTraceEvents(traceId, 2, afterId);
      all.push(...page);
      if (page.length < 2) break;
      afterId = page.at(-1)!.id;
    }
    const eventTypes = all.map((event) => event.eventType);
    assert.ok(eventTypes.includes('trace_a_first'));
    assert.ok(eventTypes.includes('trace_b_first'));
    assert.ok(!eventTypes.includes('unrelated_trace'));
    assert.ok(!eventTypes.includes('legacy_without_trace'));
    assert.deepEqual(new Set(all.map((event) => event.runId)), new Set(['run_trace_a', 'run_trace_b']));
    assert.ok(all.every((event, index) => index === 0 || event.id > all[index - 1]!.id));
    assert.equal(new Set(all.map((event) => event.id)).size, all.length);
    assert.ok(all.every((event) => (event.payload['audit_context'] as { traceId?: string })?.traceId === traceId));
    assert.equal(store.getTraceEvents(traceId, 10, all.at(-1)?.id ?? 0).length, 0);
    assert.throws(() => store.getTraceEvents('bad'), /Invalid trace ID/);
  });

  it('recovers committed trace events and artifacts after an abrupt writer-process SIGKILL', async () => {
    const crashRoot = path.join(tmpDir, 'sigkill-recovery');
    const dbPath = path.join(crashRoot, 'state.sqlite');
    const runsRoot = path.join(crashRoot, 'runs');
    const readyPath = path.join(crashRoot, 'writer-ready');
    await fsp.mkdir(crashRoot, { recursive: true });
    const storeModuleUrl = new URL('../../dispatcher/core/state-store.js', import.meta.url).href;
    const childSource = `
      import fs from 'node:fs';
      import { StateStore } from ${JSON.stringify(storeModuleUrl)};
      const [dbPath, runsRoot, readyPath] = process.argv.slice(1);
      const store = new StateStore(dbPath, runsRoot);
      const traceId = 'sigkill-trace-recovery-123456';
      store.createTask({ runId: 'run_sigkill_trace', batchId: null, role: 'tool_runner', task: 'SIGKILL recovery',
        requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
        sourceWorkspace: process.cwd(), auditContext: { traceId, correlationId: 'sigkill-correlation-123456',
          initiator: 'web_api', initiatorId: 'sigkill-test', originNodeId: 'kdk-hub', parentRunId: null } });
      store.appendEvent('run_sigkill_trace', 'committed_before_sigkill', { checkpoint: 'durable-commit' });
      await store.writeArtifact('run_sigkill_trace', 'crash-proof.txt', 'artifact survived abrupt process exit', 'text/plain');
      fs.writeFileSync(readyPath, 'ready');
      process.stdout.write('READY\\n', () => process.kill(process.pid, 'SIGKILL'));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, dbPath, runsRoot, readyPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      let ready = false;
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('READY')) ready = true; });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (!ready || !fs.existsSync(readyPath)) reject(new Error(`Crash writer did not reach checkpoint: ${stderr}`));
        else resolve({ code, signal });
      });
    });
    assert.equal(outcome.code, null);
    assert.equal(outcome.signal, 'SIGKILL');
    assert.ok(fs.existsSync(`${dbPath}-wal`), 'SIGKILL should leave the committed SQLite WAL for recovery');

    const recovered = new StateStore(dbPath, runsRoot);
    try {
      const task = recovered.getTask('run_sigkill_trace');
      assert.equal(task?.status, 'queued');
      const runs = recovered.getTraceRuns('sigkill-trace-recovery-123456');
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.runId, 'run_sigkill_trace');
      const events = recovered.getTraceEvents('sigkill-trace-recovery-123456', 100, 0);
      const committedEvents = events.filter((event) => event.eventType === 'committed_before_sigkill');
      const artifactEvents = events.filter((event) => event.eventType === 'artifact_written');
      assert.equal(committedEvents.length, 1);
      assert.equal(artifactEvents.length, 1);
      assert.equal(artifactEvents[0]?.payload['name'], 'crash-proof.txt');
      assert.equal(artifactEvents[0]?.payload['sizeBytes'], Buffer.byteLength('artifact survived abrupt process exit'));
      assert.match(String(artifactEvents[0]?.payload['sha256'] ?? ''), /^[a-f0-9]{64}$/);
      assert.ok(events.every((event) => (event.payload['audit_context'] as { traceId?: string })?.traceId === 'sigkill-trace-recovery-123456'));
      assert.equal(new Set(events.map((event) => event.id)).size, events.length);
      const artifact = await recovered.readArtifactChunk('run_sigkill_trace', 'crash-proof.txt', 0, 4096);
      assert.equal(artifact.content, 'artifact survived abrupt process exit');
      assert.equal(artifactEvents[0]?.payload['sha256'], createHash('sha256').update(artifact.content).digest('hex'));
    } finally {
      recovered.close();
    }
  });

  it('projects task metrics at transition time with trusted Agent/Workflow lineage', () => {
    const traceId = 'task-metrics-transition-trace-123';
    store.createTask({ runId: 'run_metric_transition', batchId: null, role: 'general/researcher', task: 'Metric projection',
      requestJson: '{}', affinityKey: 'base:researcher:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: 'metric-transition-correlation-123', initiator: 'web_api',
        initiatorId: 'metric-transition-test', originNodeId: 'kdk-hub', parentRunId: 'run_parent_metric',
        agentId: 'builtin:research-agent', workflowId: 'wf_metric_123', workflowNodeId: 'review' } });
    const updated = store.transitionStatus('run_metric_transition', 'succeeded', { metrics: {
      queueMs: 3, prepareMs: 5, runtimeMs: 120, validateMs: 4, totalMs: 132,
      turns: 2, toolCalls: 1, modelCalls: 2, promptTokens: 70, completionTokens: 15,
      cachedTokens: 10, reasoningTokens: 3, cacheHitRatio: 10 / 70, ttftMs: 60, tokPerSec: 22,
    } });
    assert.equal(updated?.status, 'succeeded');
    const taskSamples = store.listMetricSamples({ subjectKind: 'task', subjectId: 'run_metric_transition', limit: 100 });
    const byName = new Map(taskSamples.map((item) => [item.sample.name, item.sample]));
    assert.equal(byName.get('task.queue_wait_ms')?.value, 3);
    assert.equal(byName.get('task.prompt_tokens')?.value, 70);
    assert.equal(byName.get('task.tool_calls')?.source, 'worker_adapter');
    assert.equal(byName.get('task.model_calls')?.attribution, 'aggregate');
    assert.equal(byName.get('task.cache_hit_ratio')?.confidence, 'derived');
    assert.equal(byName.get('task.runtime_ms')?.context?.traceId, traceId);
    assert.ok(taskSamples.every((item) => item.sample.context?.nodeId === 'kdk-hub'));
    const agentSamples = store.listMetricSamples({ subjectKind: 'agent', subjectId: 'builtin:research-agent', limit: 20 });
    assert.ok(agentSamples.some((item) => item.sample.name === 'agent.execution_count'));
    const workflowSamples = store.listMetricSamples({ subjectKind: 'workflow_node', subjectId: 'wf_metric_123:review', limit: 20 });
    assert.ok(workflowSamples.some((item) => item.sample.name === 'workflow_node.execution_count'));
    assert.equal(store.listMetricSamples({ name: 'tool.invocation_count', limit: 20 }).length, 0);
    assert.equal(store.listMetricSamples({ name: 'backend.request_count', limit: 20 }).length, 0);
  });

  it('does not reverse a committed task outcome when metric sidecar storage fails', () => {
    store.createTask({ runId: 'run_metric_sidecar_failure', batchId: null, role: 'tool_runner', task: 'Sidecar failure isolation',
      requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId: 'metric-sidecar-failure-trace-123', correlationId: 'metric-sidecar-failure-correlation',
        initiator: 'web_api', initiatorId: 'metric-sidecar-test', originNodeId: 'kdk-hub', parentRunId: null } });
    const originalAppendMetricSamples = store.appendMetricSamples.bind(store);
    try {
      store.appendMetricSamples = (() => { throw new Error('simulated telemetry storage failure'); }) as typeof store.appendMetricSamples;
      const updated = store.transitionStatus('run_metric_sidecar_failure', 'succeeded', {
        metrics: { runtimeMs: 15, promptTokens: 10 },
      });
      assert.equal(updated?.status, 'succeeded');
      const failures = store.getEvents('run_metric_sidecar_failure', 50).filter((event) => event.eventType === 'metric_samples_write_failed');
      assert.equal(failures.length, 1);
      assert.ok(Number.isSafeInteger(failures[0]?.payload['sampleCount']) && Number(failures[0]?.payload['sampleCount']) > 0);
      assert.ok(!('error' in (failures[0]?.payload ?? {})));
      assert.ok(!('message' in (failures[0]?.payload ?? {})));
      assert.ok(!('stack' in (failures[0]?.payload ?? {})));
      assert.equal(store.listMetricSamples({ subjectKind: 'task', subjectId: 'run_metric_sidecar_failure', limit: 20 }).length, 0);
    } finally {
      store.appendMetricSamples = originalAppendMetricSamples;
    }
  });

  it('stores bounded metric samples, coalesces gauge buckets and retains counter observations', () => {
    const gauge = {
      schemaVersion: 1, name: 'node.memory.free_bytes', kind: 'gauge', value: 4096, unit: 'bytes',
      subject: { kind: 'node', id: 'kdk-hub' }, sampledAt: '2026-12-19T00:00:10.000Z',
      source: 'node_probe', confidence: 'measured', attribution: 'direct',
    } as const;
    const first = store.appendMetricSample(gauge);
    const coalesced = store.appendMetricSample({ ...gauge, value: 2048, sampledAt: '2026-12-19T00:00:45.000Z' });
    assert.equal(first.status, 'inserted');
    assert.equal(coalesced.status, 'coalesced');
    assert.equal(coalesced.id, first.id);
    const gaugeRows = store.listMetricSamples({ name: 'node.memory.free_bytes', subjectKind: 'node', subjectId: 'kdk-hub' });
    assert.equal(gaugeRows.length, 1);
    assert.equal(gaugeRows[0]?.sample.value, 2048);

    const counterBase = {
      schemaVersion: 1, name: 'task.prompt_tokens', kind: 'counter', value: 12, unit: 'tokens',
      subject: { kind: 'task', id: 'run_metric_counter_1' }, source: 'worker_adapter',
      confidence: 'measured', attribution: 'direct',
    } as const;
    const counter1 = store.appendMetricSample({ ...counterBase, sampledAt: '2026-12-19T00:00:10.000Z' });
    const counter2 = store.appendMetricSample({ ...counterBase, value: 5, sampledAt: '2026-12-19T00:00:11.000Z' });
    assert.equal(counter1.status, 'inserted');
    assert.equal(counter2.status, 'inserted');
    const counterRows = store.listMetricSamples({ name: 'task.prompt_tokens', subjectId: 'run_metric_counter_1' });
    assert.deepEqual(counterRows.map((row) => row.sample.value), [12, 5]);
    assert.equal(store.appendMetricSample({ ...counterBase, name: 'unknown.metric' }).status, 'rejected');

    const page1 = store.listMetricSamples({ limit: 2 });
    const page2 = store.listMetricSamples({ limit: 10, afterId: page1.at(-1)?.id });
    assert.equal(page1.length, 2);
    assert.ok(page2.every((row) => row.id > page1.at(-1)!.id));
    assert.ok(page2.length <= 10);
    assert.throws(() => store.listMetricSamples({ since: 'not-a-date' }), /Invalid metric sample since timestamp/);
  });

  it('prunes metric samples by retention age and a hard global cap', () => {
    const tempDb = path.join(tmpDir, 'bounded-metrics.sqlite');
    const tempRuns = path.join(tmpDir, 'bounded-metric-runs');
    const bounded = new StateStore(tempDb, tempRuns, { metricSampleRetentionDays: 1, metricSampleMaxSamples: 3 });
    try {
      const makeSample = (id: string, sampledAt: string) => ({
        schemaVersion: 1, name: 'task.prompt_tokens', kind: 'counter', value: 1, unit: 'tokens',
        subject: { kind: 'task', id }, sampledAt, source: 'worker_adapter', confidence: 'measured', attribution: 'direct',
      });
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();
      const expired = bounded.appendMetricSample(makeSample('run_metric_old', new Date(now - 3 * day).toISOString()));
      assert.equal(expired.status, 'rejected', 'expired samples are rejected rather than silently inserted and pruned');
      bounded.appendMetricSample(makeSample('run_metric_a', new Date(now - 10_000).toISOString()));
      bounded.appendMetricSample(makeSample('run_metric_b', new Date(now - 9_000).toISOString()));
      bounded.appendMetricSample(makeSample('run_metric_c', new Date(now - 8_000).toISOString()));
      bounded.appendMetricSample(makeSample('run_metric_d', new Date(now - 7_000).toISOString()));
      const retained = bounded.listMetricSamples({ limit: 20 });
      assert.equal(retained.length, 3);
      assert.deepEqual(retained.map((row) => row.sample.subject.id), ['run_metric_b', 'run_metric_c', 'run_metric_d']);
      const report = bounded.pruneMetricSamples(now + 2 * day);
      assert.equal(report.totalDeleted, 3);
      assert.equal(bounded.listMetricSamples({ limit: 20 }).length, 0);
    } finally {
      bounded.close();
    }
  });

  it('persists metric samples and bounded-count metadata across StateStore reopen', () => {
    const dbPath = path.join(tmpDir, 'metric-reopen.sqlite');
    const runsPath = path.join(tmpDir, 'metric-reopen-runs');
    let metricStore = new StateStore(dbPath, runsPath, { metricSampleRetentionDays: 30, metricSampleMaxSamples: 3 });
    const sample = {
      schemaVersion: 1, name: 'task.prompt_tokens', kind: 'counter', value: 25, unit: 'tokens',
      subject: { kind: 'task', id: 'run_metric_reopen_1' }, sampledAt: new Date().toISOString(),
      source: 'worker_adapter', confidence: 'measured', attribution: 'direct',
    } as const;
    try {
      metricStore.appendMetricSample(sample);
      metricStore.appendMetricSample({ ...sample, value: 30, subject: { kind: 'task', id: 'run_metric_reopen_2' } });
      assert.equal(metricStore.listMetricSamples({ limit: 20 }).length, 2);
      metricStore.close();
      metricStore = new StateStore(dbPath, runsPath, { metricSampleRetentionDays: 30, metricSampleMaxSamples: 3 });
      const rows = metricStore.listMetricSamples({ limit: 20 });
      assert.deepEqual(rows.map((row) => row.sample.value), [25, 30]);
      metricStore.appendMetricSample({ ...sample, value: 35, subject: { kind: 'task', id: 'run_metric_reopen_3' } });
      metricStore.appendMetricSample({ ...sample, value: 40, subject: { kind: 'task', id: 'run_metric_reopen_4' } });
      const boundedRows = metricStore.listMetricSamples({ limit: 20 });
      assert.equal(boundedRows.length, 3);
      assert.deepEqual(boundedRows.map((row) => row.sample.subject.id), [
        'run_metric_reopen_2', 'run_metric_reopen_3', 'run_metric_reopen_4',
      ]);
    } finally {
      metricStore.close();
    }
  });

  it('reopens a trace timeline without losing run relationships, event order or cursor position', () => {
    const traceId = 'restart-safe-trace-123456';
    const create = (runId: string, parentRunId: string | null) => store.createTask({
      runId, batchId: null, role: 'tool_runner', task: 'Restart trace test', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: `${runId}-correlation`, initiator: 'web_api' as const,
        initiatorId: 'restart-trace-test', originNodeId: 'kdk-hub', parentRunId },
    });
    create('run_restart_root', null);
    store.appendEvent('run_restart_root', 'root_before_restart', { marker: 'root' });
    create('run_restart_child', 'run_restart_root');
    store.appendEvent('run_restart_child', 'child_before_restart', { marker: 'child' });
    const before = store.getTraceEvents(traceId, 500, 0);
    const firstPage = store.getTraceEvents(traceId, 2, 0);
    const cursor = firstPage.at(-1)?.id ?? 0;
    const lineCountsBefore = ['run_restart_root', 'run_restart_child'].map((runId) =>
      fs.readFileSync(path.join(tmpDir, 'runs', runId, 'events.jsonl'), 'utf8').trim().split('\n').length);

    store.close();
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    const after = store.getTraceEvents(traceId, 500, 0);
    const continued = store.getTraceEvents(traceId, 500, cursor);
    const runs = store.getTraceRuns(traceId);
    const lineCountsAfter = ['run_restart_root', 'run_restart_child'].map((runId) =>
      fs.readFileSync(path.join(tmpDir, 'runs', runId, 'events.jsonl'), 'utf8').trim().split('\n').length);
    assert.deepEqual(after.map((event) => event.id), before.map((event) => event.id));
    assert.deepEqual(after.map((event) => event.eventType), before.map((event) => event.eventType));
    assert.deepEqual(continued.map((event) => event.id), after.filter((event) => event.id > cursor).map((event) => event.id));
    assert.equal(new Set(after.map((event) => event.id)).size, after.length);
    assert.deepEqual(runs.map((run) => run.runId), ['run_restart_root', 'run_restart_child']);
    assert.equal(runs[1]?.parentRunId, 'run_restart_root');
    assert.ok(after.every((event) => (event.payload['audit_context'] as { traceId?: string })?.traceId === traceId));
    assert.deepEqual(lineCountsAfter, lineCountsBefore);
  });

  it('redacts suffixed credential fields in persisted trace events while retaining token metrics', () => {
    const traceId = 'suffix-redaction-trace-123456';
    const marker = String.fromCharCode(117, 110, 105, 116, 45, 101, 118, 101, 110, 116, 45, 114, 101, 100, 97, 99, 116, 45, 49, 50, 51);
    store.createTask({ runId: 'run_trace_suffix_redaction', batchId: null, role: 'tool_runner', task: 'Redaction test',
      requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: 'suffix-redaction-correlation-123456', initiator: 'web_api',
        initiatorId: 'suffix-redaction-test', originNodeId: 'kdk-hub', parentRunId: null } });
    const fieldName = ['service', '_secret'].join('');
    store.appendEvent('run_trace_suffix_redaction', 'credential_probe', {
      nested: { [fieldName]: marker, oauth_token: marker, api_key_value: marker, prompt_tokens: 17, token_count: 9 },
      detail: `service_secret_value=${marker}; api_key_value=${marker}`,
    });
    const event = store.getEvents('run_trace_suffix_redaction', 20).find((item) => item.eventType === 'credential_probe');
    assert.ok(event);
    const nested = event.payload['nested'] as Record<string, unknown>;
    assert.equal(nested[fieldName], '[REDACTED]');
    assert.equal(nested['oauth_token'], '[REDACTED]');
    assert.equal(nested['api_key_value'], '[REDACTED]');
    assert.equal(nested['prompt_tokens'], 17);
    assert.equal(nested['token_count'], 9);
    assert.ok(!JSON.stringify(event.payload).includes(marker));
  });

  it('records metadata-only artifact events with the task trace context and redacts secrets', async () => {
    const traceId = 'artifact-trace-context-123456';
    store.createTask({ runId: 'run_trace_artifact', batchId: null, role: 'tool_runner', task: 'Artifact test',
      requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: 'artifact-correlation-123456', initiator: 'web_api',
        initiatorId: 'artifact-test', originNodeId: 'kdk-hub', parentRunId: null } });
    const fieldName = String.fromCharCode(97, 112, 105, 95, 107, 101, 121);
    const marker = String.fromCharCode(117, 110, 105, 116, 45, 116, 101, 115, 116, 45, 112, 108, 97, 99, 101, 104, 111, 108, 100, 101, 114, 45, 49, 50, 51, 52, 53);
    const artifact = await store.writeArtifact('run_trace_artifact', 'trace-report.json',
      JSON.stringify({ status: 'ok', [fieldName]: marker, content: 'must-not-enter-event' }), 'application/json');
    const event = store.getEvents('run_trace_artifact', 50).find((item) => item.eventType === 'artifact_written');
    assert.ok(event);
    assert.equal(event.payload['source'], 'worker');
    assert.equal(event.payload['name'], artifact.name);
    assert.equal(event.payload['sha256'], artifact.sha256);
    assert.equal(event.payload['sizeBytes'], artifact.sizeBytes);
    assert.equal((event.payload['audit_context'] as { traceId?: string })?.traceId, traceId);
    assert.ok(!('content' in event.payload));
    assert.ok(!JSON.stringify(event.payload).includes(marker));
    assert.ok(!JSON.stringify(event.payload).includes('must-not-enter-event'));
    const written = await store.readArtifactChunk('run_trace_artifact', 'trace-report.json', 0, 4096);
    assert.ok(!written.content.includes(marker));
    assert.ok(written.content.includes('[REDACTED]'));
    const artifactSubjectId = (await import('../../dispatcher/core/metrics.js')).stableMetricSubjectId('artifact', 'run_trace_artifact:trace-report.json');
    const artifactMetrics = store.listMetricSamples({ subjectKind: 'artifact', subjectId: artifactSubjectId, limit: 20 });
    assert.ok(artifactMetrics.some((item) => item.sample.name === 'artifact.write_count' && item.sample.value === 1));
    assert.ok(artifactMetrics.some((item) => item.sample.name === 'artifact.size_bytes' && item.sample.value === artifact.sizeBytes));
    assert.ok(artifactMetrics.every((item) => item.sample.context?.traceId === traceId));
  });

  it('indexes trusted trace runs and returns parent, Agent and Workflow relationships without prompts', () => {
    const traceId = 'trace-hierarchy-123456789';
    const create = (runId: string, context: Record<string, unknown>) => store.createTask({
      runId, batchId: null, role: 'tool_runner', task: 'Sensitive task prompt must not be returned', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: `${runId}-correlation`, initiator: 'web_api' as const,
        initiatorId: 'trace-hierarchy-test', originNodeId: 'kdk-hub', parentRunId: null, ...context },
    });
    create('run_trace_root', {});
    create('run_trace_agent', { parentRunId: 'run_trace_root', agentId: 'builtin:coding/scout' });
    create('run_trace_workflow', { parentRunId: 'run_trace_root', workflowId: 'wf_trace_1', workflowNodeId: 'compile' });
    store.createTask({ runId: 'run_trace_other', batchId: null, role: 'tool_runner', task: 'Other', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30, sourceWorkspace: tmpDir,
      auditContext: { traceId: 'other-trace-123456', correlationId: 'other-correlation', initiator: 'web_api',
        initiatorId: 'trace-hierarchy-test', originNodeId: 'kdk-hub', parentRunId: null } });
    store.createTask({ runId: 'run_trace_legacy', batchId: null, role: 'tool_runner', task: 'Legacy', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30, sourceWorkspace: tmpDir });

    const runs = store.getTraceRuns(traceId);
    assert.deepEqual(runs.map((run) => run.runId), ['run_trace_root', 'run_trace_agent', 'run_trace_workflow']);
    assert.equal(runs[1]?.parentRunId, 'run_trace_root');
    assert.equal(runs[1]?.agentId, 'builtin:coding/scout');
    assert.equal(runs[2]?.workflowId, 'wf_trace_1');
    assert.equal(runs[2]?.workflowNodeId, 'compile');
    assert.ok(!JSON.stringify(runs).includes('Sensitive task prompt'));
    assert.throws(() => store.getTraceRuns('bad'), /Invalid trace ID/);
  });

  it('backfills scoped dedupe keys when upgrading from the P10.4 audit context schema', () => {
    const dbPath = path.join(tmpDir, 'state.sqlite');
    const auditContext = {
      traceId: 'legacy-dedupe-trace-12345678',
      correlationId: 'legacy-dedupe-trace-12345678',
      initiator: 'remote_mcp' as const,
      initiatorId: 'authenticated-hub-client',
      originNodeId: 'kdk-hub',
      parentRunId: null,
    };
    store.createTask({
      runId: 'run_legacy_audit_dedupe', batchId: null, role: 'scout', task: 'Legacy audit task',
      requestJson: '{}', affinityKey: 'base:scout:live', priority: 0, auditContext, maxRetries: 0,
      timeoutSeconds: 30, sourceWorkspace: tmpDir,
    });
    store.close();

    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec('DROP INDEX IF EXISTS idx_tasks_audit_dedupe_key');
    legacyDb.exec('ALTER TABLE tasks DROP COLUMN audit_dedupe_key');
    legacyDb.close();

    store = new StateStore(dbPath, path.join(tmpDir, 'runs'));
    assert.equal(store.getTaskByAuditContext(auditContext)?.runId, 'run_legacy_audit_dedupe');
  });

  it('adds audit context metadata when opening a pre-P10.4 SQLite schema', () => {
    const dbPath = path.join(tmpDir, 'state.sqlite');
    store.createTask({
      runId: 'run_legacy_before_audit_context',
      batchId: null,
      role: 'scout',
      task: 'Legacy task',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    store.close();

    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec('DROP INDEX IF EXISTS idx_tasks_audit_dedupe_key');
    legacyDb.exec('DROP INDEX IF EXISTS idx_tasks_trace_id');
    legacyDb.exec('ALTER TABLE tasks DROP COLUMN audit_context_json');
    legacyDb.exec('ALTER TABLE tasks DROP COLUMN audit_dedupe_key');
    legacyDb.close();

    store = new StateStore(dbPath, path.join(tmpDir, 'runs'));
    assert.equal(store.getTask('run_legacy_before_audit_context')?.auditContext, null);
    const auditContext = {
      traceId: 'post-migration-trace-12345678',
      correlationId: 'post-migration-trace-12345678',
      initiator: 'mcp_client' as const,
      initiatorId: 'local-stdio',
      originNodeId: 'kdk-hub',
      parentRunId: null,
    };
    const migrated = store.createTask({
      runId: 'run_after_audit_migration',
      batchId: null,
      role: 'scout',
      task: 'New task after migration',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      auditContext,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    assert.deepEqual(migrated.auditContext, auditContext);
  });

  it('paginates artifacts and blocks path traversal', async () => {
    store.createTask({
      runId: 'run_art_1',
      batchId: null,
      role: 'tool_runner',
      task: 'Snapshot',
      requestJson: '{}',
      affinityKey: 'base:tool_runner:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });

    const content = '0123456789'.repeat(10); // 100 bytes
    const entry = await store.writeArtifact('run_art_1', 'sample.txt', content);
    assert.equal(entry.sizeBytes, 100);

    const chunk1 = await store.readArtifactChunk('run_art_1', 'sample.txt', 0, 40);
    assert.equal(chunk1.returnedBytes, 40);
    assert.equal(chunk1.eof, false);

    const chunk2 = await store.readArtifactChunk('run_art_1', 'sample.txt', 40, 100);
    assert.equal(chunk2.returnedBytes, 60);
    assert.equal(chunk2.eof, true);
    assert.equal(chunk1.content + chunk2.content, content);

    await assert.rejects(
      () => store.readArtifactChunk('run_art_1', '../../etc/passwd', 0, 100),
    );
  });

  it('reconciles queued and retry-wait tasks on restart without replaying them', async () => {
    const create = (runId: string, maxRetries: number) => store.createTask({
      runId,
      batchId: null,
      role: 'scout',
      task: runId,
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });
    create('run_recover_queued', 0);
    create('run_recover_retry_wait', 2);
    // Simulate a crash after the recovery decision was committed but before the status transition.
    store.appendEvent('run_recover_queued', 'task_recovery_decision', {
      decision: 'fail_closed_no_replay', previousStatus: 'queued', replayed: false,
    });
    store.transitionStatus('run_recover_retry_wait', 'retry_wait', { attempts: 1 });

    const mockWs: WorkspaceProvider = {
      name: 'mock',
      prepare: async () => { throw new Error('unused'); },
      cleanupStaleWorktree: async () => {},
    };
    const recovered = await store.recoverOrphanedTasks(mockWs);
    assert.ok(recovered.includes('run_recover_queued'));
    assert.ok(recovered.includes('run_recover_retry_wait'));
    assert.equal(store.getTask('run_recover_queued')?.status, 'failed');
    assert.equal(store.getTask('run_recover_queued')?.errorCode, 'dispatcher_restarted_before_execution');
    assert.equal(store.getTask('run_recover_retry_wait')?.status, 'failed');
    assert.equal(store.getTask('run_recover_retry_wait')?.errorCode, 'dispatcher_restarted_during_retry_wait');
    for (const runId of ['run_recover_queued', 'run_recover_retry_wait']) {
      const decisions = store.getEvents(runId).filter((event) => event.eventType === 'task_recovery_decision');
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]?.payload['decision'], 'fail_closed_no_replay');
      assert.equal(decisions[0]?.payload['replayed'], false);
    }
    assert.deepEqual(await store.recoverOrphanedTasks(mockWs), []);
  });

  it('recovers orphaned running/preparing tasks on startup and cleans stale worktrees', async () => {
    store.createTask({
      runId: 'run_orphan_1',
      batchId: null,
      role: 'scout',
      task: 'Crashed run',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });
    store.transitionStatus('run_orphan_1', 'running', {
      worktreePath: path.join(tmpDir, 'stale-wt'),
    });

    const cleanedPaths: string[] = [];
    const mockWs: WorkspaceProvider = {
      name: 'mock',
      prepare: async () => {
        throw new Error('unused');
      },
      cleanupStaleWorktree: async (wt) => {
        cleanedPaths.push(wt);
      },
    };

    const recovered = await store.recoverOrphanedTasks(mockWs);
    assert.deepEqual(recovered, ['run_orphan_1']);
    assert.deepEqual(cleanedPaths, [path.join(tmpDir, 'stale-wt')]);

    const task = store.getTask('run_orphan_1');
    assert.equal(task?.status, 'failed');
    assert.equal(task?.errorCode, 'dispatcher_restarted');
    assert.equal(task?.worktreePath, null);
  });

  it('redacts credentials before persisting text artifacts', async () => {
    const source = [
      'Authorization: Bearer artifact-token-value-123456',
      '{"api_key":"artifact-api-key-value-123456"}',
      'https://user:artifact-password-123456@example.invalid/path',
    ].join('\\n');
    const artifact = await store.writeArtifact('run_redacted_artifact', 'diagnostic.log', source, 'text/plain; charset=utf-8');
    const saved = await store.readArtifactChunk('run_redacted_artifact', artifact.name);
    assert.ok(!saved.content.includes('artifact-token-value-123456'));
    assert.ok(!saved.content.includes('artifact-api-key-value-123456'));
    assert.ok(!saved.content.includes('artifact-password-123456'));
    assert.ok(saved.content.includes('[REDACTED]'));
  });

  it('rolls back task creation when initial audit event persistence fails', () => {
    const runId = 'run_initial_event_rollback';
    const faultDb = new DatabaseSync(path.join(tmpDir, 'state.sqlite'));
    faultDb.exec(`CREATE TRIGGER inject_initial_status_event_failure BEFORE INSERT ON task_events
      WHEN NEW.run_id = '${runId}' AND NEW.event_type = 'status_changed'
      BEGIN SELECT RAISE(ABORT, 'injected_initial_event_failure'); END;`);
    faultDb.close();

    assert.throws(() => store.createTask({
      runId, batchId: null, role: 'scout', task: 'Atomic create test',
      requestJson: '{}', affinityKey: 'base:scout:live', priority: 0, maxRetries: 0,
      timeoutSeconds: 30, sourceWorkspace: tmpDir,
    }), /injected_initial_event_failure/);
    assert.equal(store.getTask(runId), null);
    assert.deepEqual(store.getEvents(runId), []);
    assert.equal(fs.existsSync(path.join(tmpDir, 'runs', runId, 'events.jsonl')), false);

    const cleanupDb = new DatabaseSync(path.join(tmpDir, 'state.sqlite'));
    cleanupDb.exec('DROP TRIGGER IF EXISTS inject_initial_status_event_failure');
    cleanupDb.close();
  });

  it('bounds event mirrors with compressed archives while retaining the complete SQLite journal', () => {
    store.close();
    store = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { eventMirrorMaxFileBytes: 1024, eventMirrorRotateCount: 2, eventMirrorCompress: true },
    );
    const runId = 'run_event_rotation';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Event mirror rotation', requestJson: '{}',
      affinityKey: 'base:scout:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });

    for (let index = 0; index < 24; index += 1) {
      store.appendEvent(runId, 'rotation_probe', { sequence: index, note: 'bounded-event-record' });
    }

    const runDir = store.getRunDir(runId);
    const mirrorPath = path.join(runDir, 'events.jsonl');
    assert.ok(fs.statSync(mirrorPath).size <= 1024);
    const archives = fs.readdirSync(runDir)
      .filter((name) => /^events\.jsonl\.\d{8}T\d{9}Z-[a-f0-9-]{36}\.gz$/.test(name));
    assert.ok(archives.length > 0);
    assert.ok(archives.length <= 2);
    for (const archive of archives) {
      const bytes = gunzipSync(fs.readFileSync(path.join(runDir, archive)));
      assert.ok(bytes.toString('utf8').endsWith('\n'));
    }

    const events = store.getEvents(runId, 500);
    assert.ok(events.filter((event) => event.eventType === 'rotation_probe').length === 24);
    assert.ok(events.some((event) => event.eventType === 'status_changed'));
  });

  it('falls back to plain archives when gzip would exceed the configured file cap', () => {
    store.close();
    const maxFileBytes = 300;
    store = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { eventMirrorMaxFileBytes: maxFileBytes, eventMirrorRotateCount: 1, eventMirrorCompress: true },
    );
    const runId = 'run_event_archive_plain_fallback';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Event archive compression fallback', requestJson: '{}',
      affinityKey: 'base:scout:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    const runDir = store.getRunDir(runId);
    const mirrorPath = path.join(runDir, 'events.jsonl');
    const raw = Buffer.concat([randomBytes(maxFileBytes - 1), Buffer.from('\n')]);
    assert.ok(gzipSync(raw).length > maxFileBytes);
    fs.writeFileSync(mirrorPath, raw);

    store.appendEvent(runId, 'fallback_probe', { note: 'new mirror record' });

    const archiveNames = fs.readdirSync(runDir)
      .filter((name) => /^events\.jsonl\.\d{8}T\d{9}Z-[a-f0-9-]{36}$/.test(name));
    assert.equal(archiveNames.length, 1);
    const archivePath = path.join(runDir, archiveNames[0]!);
    assert.deepEqual(fs.readFileSync(archivePath), raw);
    assert.ok(fs.statSync(archivePath).size <= maxFileBytes);
    assert.ok(store.getEvents(runId, 500).some((event) => event.eventType === 'fallback_probe'));
  });

  it('keeps the active event mirror intact when a matching archive path is a symlink', () => {
    store.close();
    store = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { eventMirrorMaxFileBytes: 1024, eventMirrorRotateCount: 1, eventMirrorCompress: true },
    );
    const runId = 'run_event_archive_symlink';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Event archive symlink', requestJson: '{}',
      affinityKey: 'base:scout:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    const runDir = store.getRunDir(runId);
    const mirrorPath = path.join(runDir, 'events.jsonl');
    for (let index = 0; index < 20 && fs.statSync(mirrorPath).size < 700; index += 1) {
      store.appendEvent(runId, 'fill_probe', { sequence: index, value: 'fill-event-mirror' });
    }
    const before = fs.readFileSync(mirrorPath);
    const target = path.join(runDir, 'archive-target.txt');
    fs.writeFileSync(target, 'preserve target');
    const archiveLink = path.join(
      runDir,
      'events.jsonl.20261218T123456789Z-12345678-1234-1234-1234-123456789abc.gz',
    );
    fs.symlinkSync(target, archiveLink);

    store.appendEvent(runId, 'rotation_rejected', { note: 'n'.repeat(200) });

    assert.deepEqual(fs.readFileSync(mirrorPath), before);
    assert.equal(fs.readlinkSync(archiveLink), target);
    assert.ok(store.getEvents(runId, 500).some((event) => event.eventType === 'rotation_rejected'));
  });

  it('rebuilds only the bounded event mirror tail while keeping the full SQLite journal', async () => {
    store.close();
    store = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { eventMirrorMaxFileBytes: 1024, eventMirrorRotateCount: 2, eventMirrorCompress: true },
    );
    const runId = 'run_event_mirror_rebuild_bound';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Event mirror rebuild bound', requestJson: '{}',
      affinityKey: 'base:scout:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    for (let index = 0; index < 24; index += 1) {
      store.appendEvent(runId, 'rebuild_probe', { sequence: index, value: 'mirror-rebuild' });
    }
    const mirrorPath = path.join(store.getRunDir(runId), 'events.jsonl');
    await fsp.unlink(mirrorPath);

    const report = store.reconcileEventMirrors();

    assert.equal(report.repaired, 1);
    assert.ok(fs.statSync(mirrorPath).size <= 1024);
    assert.equal(store.getLatestEventId(runId), store.getEvents(runId, 500).at(-1)?.id);
    assert.equal(store.getEvents(runId, 500).filter((event) => event.eventType === 'rebuild_probe').length, 24);
  });

  it('persists an event larger than the mirror cap in SQLite without exceeding the mirror bound', () => {
    store.close();
    store = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { eventMirrorMaxFileBytes: 1024, eventMirrorRotateCount: 1, eventMirrorCompress: true },
    );
    const runId = 'run_oversized_event_mirror';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Oversized event mirror', requestJson: '{}',
      affinityKey: 'base:scout:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    const mirrorPath = path.join(store.getRunDir(runId), 'events.jsonl');
    const beforeSize = fs.statSync(mirrorPath).size;

    store.appendEvent(runId, 'oversized_probe', { body: 'x'.repeat(2048) });

    assert.equal(fs.statSync(mirrorPath).size, beforeSize);
    assert.ok(store.getEvents(runId, 500).some((event) => event.eventType === 'oversized_probe'));
  });

  it('repairs truncated JSONL event mirrors from the canonical SQLite journal', () => {
    store.createTask({
      runId: 'run_mirror_repair', batchId: null, role: 'scout', task: 'Repair event mirror',
      requestJson: '{}', affinityKey: 'base:scout:live', priority: 0, maxRetries: 0,
      timeoutSeconds: 30, sourceWorkspace: tmpDir,
    });
    store.transitionStatus('run_mirror_repair', 'preparing');
    store.transitionStatus('run_mirror_repair', 'running');
    store.transitionStatus('run_mirror_repair', 'succeeded');
    const canonical = store.getEvents('run_mirror_repair');
    const mirrorPath = path.join(tmpDir, 'runs', 'run_mirror_repair', 'events.jsonl');
    fs.writeFileSync(mirrorPath, '{truncated-json', 'utf8');

    const repaired = store.reconcileEventMirrors();
    assert.deepEqual(repaired, { checked: 1, repaired: 1, failed: 0 });
    const mirrored = fs.readFileSync(mirrorPath, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line));
    assert.equal(mirrored.length, canonical.length);
    assert.deepEqual(mirrored.map((entry) => entry.event), canonical.map((event) => event.eventType));
    assert.deepEqual(store.reconcileEventMirrors(), { checked: 1, repaired: 0, failed: 0 });
  });

  it('rolls back task status and SQLite events together when a terminal event insert fails', () => {
    const dbPath = path.join(tmpDir, 'state.sqlite');
    const runId = 'run_atomic_terminal';
    store.createTask({
      runId, batchId: null, role: 'scout', task: 'Atomic terminal transition',
      requestJson: '{}', affinityKey: 'base:scout:live', priority: 0, maxRetries: 0,
      timeoutSeconds: 30, sourceWorkspace: tmpDir,
    });
    store.transitionStatus(runId, 'preparing');
    store.transitionStatus(runId, 'running');
    const beforeEvents = store.getEvents(runId);

    const faultDb = new DatabaseSync(dbPath);
    faultDb.exec(`CREATE TRIGGER inject_task_outcome_failure BEFORE INSERT ON task_events
      WHEN NEW.event_type = 'task_outcome' BEGIN SELECT RAISE(ABORT, 'injected_failure'); END;`);
    faultDb.close();

    assert.throws(() => store.transitionStatus(runId, 'succeeded'), /injected_failure/);
    assert.equal(store.getTask(runId)?.status, 'running');
    const afterEvents = store.getEvents(runId);
    assert.equal(afterEvents.length, beforeEvents.length);
    assert.ok(!afterEvents.some((event) => event.eventType === 'task_outcome'));
    assert.ok(!afterEvents.some((event) => event.eventType === 'status_changed' && event.payload['to'] === 'succeeded'));

    const repaired = store.reconcileEventMirrors();
    assert.equal(repaired.failed, 0);
    const mirror = fs.readFileSync(path.join(tmpDir, 'runs', runId, 'events.jsonl'), 'utf8');
    assert.ok(!mirror.includes('"to":"succeeded"'));
    assert.ok(!mirror.includes('"event":"task_outcome"'));

    const cleanupDb = new DatabaseSync(dbPath);
    cleanupDb.exec('DROP TRIGGER IF EXISTS inject_task_outcome_failure');
    cleanupDb.close();
  });

  it('redacts legacy text artifacts before returning paginated reads', async () => {
    const runId = 'run_legacy_redacted_artifact';
    const original = [
      'Authorization: Bearer legacy-artifact-token-123456789',
      '{"api_key":"legacy-api-key-123456789"}',
      'https://user:legacy-password-123456789@example.invalid/private',
    ].join(String.fromCharCode(10));
    const entry = await store.writeArtifact(runId, 'legacy.log', 'placeholder', 'text/plain; charset=utf-8');
    const legacyPath = path.join(tmpDir, 'runs', runId, entry.relativePath);
    // Simulate an artifact written by a pre-P10.3 version before read-time redaction existed.
    fs.writeFileSync(legacyPath, original, 'utf8');

    let offset = 0;
    let totalBytes = Number.POSITIVE_INFINITY;
    let content = '';
    while (offset < totalBytes) {
      const chunk = await store.readArtifactChunk(runId, entry.name, offset, 24);
      content += chunk.content;
      totalBytes = chunk.totalBytes;
      offset += chunk.returnedBytes;
      if (chunk.eof) break;
    }

    assert.equal(Buffer.byteLength(content), totalBytes);
    assert.ok(!content.includes('legacy-artifact-token-123456789'));
    assert.ok(!content.includes('legacy-api-key-123456789'));
    assert.ok(!content.includes('legacy-password-123456789'));
    assert.ok(content.includes('[REDACTED]'));

    const legacyRequestPath = path.join(tmpDir, 'runs', runId, 'request.json');
    fs.writeFileSync(legacyRequestPath, JSON.stringify({ authorization: 'Bearer legacy-request-token-123456789' }), 'utf8');
    const requestChunk = await store.readArtifactChunk(runId, 'request.json');
    assert.ok(!requestChunk.content.includes('legacy-request-token-123456789'));
    assert.equal(JSON.parse(requestChunk.content).authorization, '[REDACTED]');
  });

  it('redacts task requests, results, events and approval notes before persistence', () => {
    const secret = 'persistent-secret-value-123456';
    const runId = 'run_redacted_persistence';
    store.createTask({
      runId,
      batchId: null,
      role: 'tool_runner',
      task: `Inspect api_key: ${secret}`,
      requestJson: JSON.stringify({ role: 'tool_runner', tool_args: { api_key: secret } }),
      affinityKey: 'base:tool_runner:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });

    const requestFile = fs.readFileSync(path.join(tmpDir, 'runs', runId, 'request.json'), 'utf8');
    assert.ok(!requestFile.includes(secret));
    assert.ok(!JSON.stringify(store.getTask(runId)).includes(secret));

    store.transitionStatus(runId, 'failed', {
      summary: `Authorization: Bearer ${secret}`,
      result: { message: `password: ${secret}` },
      errorMessage: `client_secret=${secret}`,
    });
    store.appendEvent(runId, 'credential_probe', { token: secret, note: `secret: ${secret}` });
    store.updateApproval(runId, 'approved', `password: ${secret}`);

    const resultFile = fs.readFileSync(path.join(tmpDir, 'runs', runId, 'result.json'), 'utf8');
    const eventsFile = fs.readFileSync(path.join(tmpDir, 'runs', runId, 'events.jsonl'), 'utf8');
    const storedTask = store.getTask(runId);
    const events = store.getEvents(runId);
    for (const serialized of [requestFile, resultFile, eventsFile, JSON.stringify(storedTask), JSON.stringify(events)]) {
      assert.ok(!serialized.includes(secret));
    }
    assert.ok(!storedTask?.approvalNote?.includes(secret));
    assert.ok(resultFile.includes('[REDACTED]'));
  });

  it('stamps trusted event metadata with the configured node id in SQLite and events.jsonl', () => {
    const nodeIdStore = new StateStore(
      path.join(tmpDir, 'node-alpha.sqlite'),
      path.join(tmpDir, 'runs-node-alpha'),
      { nodeId: 'node-alpha' },
    );
    try {
      nodeIdStore.createTask({
        runId: 'run_node_alpha',
        batchId: null,
        role: 'scout',
        task: 'Node metadata test',
        requestJson: '{}',
        affinityKey: 'base:scout:live',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      nodeIdStore.appendEvent('run_node_alpha', 'node_metadata_probe', { detail: 'fixed' });

      const event = nodeIdStore.getEvents('run_node_alpha')
        .find((entry) => entry.eventType === 'node_metadata_probe');
      assert.ok(event);
      const mirrorLine = fs
        .readFileSync(path.join(tmpDir, 'runs-node-alpha', 'run_node_alpha', 'events.jsonl'), 'utf8')
        .trim()
        .split(String.fromCharCode(10))
        .map((line) => JSON.parse(line))
        .find((entry: { event?: string }) => entry.event === 'node_metadata_probe');
      assert.ok(mirrorLine);
      for (const key of ['schema_version', 'run_id', 'node_id', 'correlation_id', 'agent_id']) {
        assert.deepEqual(mirrorLine[key], event.payload[key], `mismatch for ${key}`);
      }
      assert.equal(event.payload['schema_version'], 1);
      assert.equal(event.payload['run_id'], 'run_node_alpha');
      assert.equal(event.payload['node_id'], 'node-alpha');
      assert.equal(event.payload['correlation_id'], null);
      assert.equal(event.payload['agent_id'], null);
    } finally {
      nodeIdStore.close();
    }
  });

  it('defaults node_id to null when no nodeId is configured', () => {
    const plainStore = new StateStore(
      path.join(tmpDir, 'plain-node.sqlite'),
      path.join(tmpDir, 'runs-plain-node'),
    );
    try {
      plainStore.createTask({
        runId: 'run_plain_node',
        batchId: null,
        role: 'scout',
        task: 'Null node metadata test',
        requestJson: '{}',
        affinityKey: 'base:scout:live',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      plainStore.appendEvent('run_plain_node', 'plain_node_probe', { detail: 'fixed' });

      const event = plainStore.getEvents('run_plain_node')
        .find((entry) => entry.eventType === 'plain_node_probe');
      assert.ok(event);
      assert.equal(event.payload['node_id'], null);
    } finally {
      plainStore.close();
    }
  });

  it('prefers trusted audit correlation and snake_case agent fields over forged payload fields', () => {
    const metaStore = new StateStore(
      path.join(tmpDir, 'meta-precedence.sqlite'),
      path.join(tmpDir, 'runs-meta-precedence'),
    );
    try {
      metaStore.createTask({
        runId: 'run_meta_precedence',
        batchId: null,
        role: 'scout',
        task: 'Metadata precedence test',
        requestJson: '{}',
        affinityKey: 'base:scout:live',
        priority: 0,
        auditContext: {
          traceId: 'trusted-correlation',
          correlationId: 'trusted-correlation',
          initiator: 'web_api',
          initiatorId: 'local-dashboard',
          originNodeId: 'kdk-hub',
          parentRunId: null,
        },
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      metaStore.appendEvent('run_meta_precedence', 'meta_precedence_probe', {
        correlation_id: 'forged-snake',
        traceId: 'forged-camel',
        correlationId: 'forged-camel',
        agent_id: 'agent-snake',
        agentId: 'agent-camel',
      });
      const first = metaStore.getEvents('run_meta_precedence')
        .find((entry) => entry.eventType === 'meta_precedence_probe');
      assert.ok(first);
      assert.equal(first.payload['correlation_id'], 'trusted-correlation');
      assert.equal(first.payload['agent_id'], 'agent-snake');

      metaStore.appendEvent('run_meta_precedence', 'meta_fallback_probe', {
        agent_id: 42,
        agentId: 'agent-camel-fallback',
      });
      const second = metaStore.getEvents('run_meta_precedence')
        .find((entry) => entry.eventType === 'meta_fallback_probe');
      assert.ok(second);
      assert.equal(second.payload['agent_id'], 'agent-camel-fallback');
    } finally {
      metaStore.close();
    }
  });

  it('defaults task event provenance to hub and accepts only trusted worker or agent source options', () => {
    const runId = 'run_event_source_metadata';
    store.createTask({
      runId,
      batchId: null,
      role: 'scout',
      task: 'Task event source metadata',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });

    store.appendEvent(runId, 'hub_source_probe', { source: 'worker', detail: 'hub' });
    store.appendEvent(
      runId,
      'worker_source_probe',
      { source: 'agent', detail: 'worker' },
      { source: 'worker' },
    );
    store.appendEvent(
      runId,
      'agent_source_probe',
      { source: 'worker', agent_id: 'agent-a', detail: 'agent' },
      { source: 'agent' },
    );

    const events = store.getEvents(runId);
    assert.equal(events.find((event) => event.eventType === 'hub_source_probe')?.payload['source'], 'hub');
    assert.equal(events.find((event) => event.eventType === 'worker_source_probe')?.payload['source'], 'worker');
    assert.equal(events.find((event) => event.eventType === 'agent_source_probe')?.payload['source'], 'agent');
  });

});
