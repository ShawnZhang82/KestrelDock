import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

describe('P11.5 Agent quality sample query', () => {
  let root: string;
  let store: StateStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-agent-quality-store-'));
    store = new StateStore(path.join(root, 'state.sqlite'), path.join(root, 'runs'));
  });

  afterEach(async () => {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  function createTask(runId: string, withRoute: boolean, routeAgentId: string | null = 'builtin:coding/scout') {
    store.createTask({
      runId,
      batchId: null,
      role: 'coding/scout',
      task: 'PRIVATE_TASK_BODY_must_not_be_returned',
      requestJson: JSON.stringify({ role: 'coding/scout', task: 'PRIVATE_REQUEST_BODY', api_key: 'PRIVATE_REQUEST_SECRET' }),
      affinityKey: 'base:coding/scout:live',
      priority: 0,
      maxRetries: 1,
      timeoutSeconds: 60,
      sourceWorkspace: root,
    });
    if (withRoute) {
      store.appendEvent(runId, 'agent_route_selected', {
        agentId: routeAgentId,
        agentVersion: '1.4.0',
        roleId: 'coding/scout',
        roleGroup: 'coding',
        taskClass: 'coding/scout',
        difficultyBand: 'high',
        difficultySource: 'caller_declared',
        routeStatus: 'pinned',
        api_key: 'PRIVATE_ROUTE_SECRET',
      });
    }
    store.transitionStatus(runId, 'preparing');
    store.transitionStatus(runId, 'running');
    store.transitionStatus(runId, 'succeeded', {
      metrics: {
        queueMs: 15,
        runtimeMs: 120,
        totalMs: 145,
        promptTokens: 100,
        completionTokens: 50,
        modelCalls: 1,
        toolCalls: 2,
      },
      audit: {
        role: 'coding/scout',
        roleConfigHash: 'a'.repeat(64),
        profileName: 'test-profile',
        profileConfigHash: 'b'.repeat(64),
        adapterName: 'tool_worker',
        capability: null,
        backendName: null,
        baseModelId: null,
        quant: null,
        adapterId: null,
        adapterCheckpoint: null,
        adapterSha256: null,
        reasoningMode: null,
        dataPolicy: 'local_only',
        sandboxProfile: 'readonly_local_only',
        sandboxed: true,
        sandboxType: 'test_sandbox',
        baseRevision: 'c'.repeat(40),
        isDirty: false,
        l1PrefixHash: null,
      },
      result: { summary: 'structured safe summary' },
    });
  }

  it('returns only tasks with explicit Agent route evidence and excludes raw request/task fields', () => {
    createTask('run_quality_routed', true);
    createTask('run_quality_legacy', false);
    createTask('run_quality_role_only', true, null);
    const page = store.listAgentQualitySamples(new Date(Date.now() - 60_000).toISOString(), 50);
    assert.equal(page.truncated, false);
    assert.equal(page.samples.length, 1);
    const sample = page.samples[0]!;
    assert.equal(sample.runId, 'run_quality_routed');
    assert.equal(sample.status, 'succeeded');
    assert.equal(sample.approvalStatus, null);
    assert.equal(sample.reviewRunId, null);
    assert.equal(JSON.parse(sample.metricsJson ?? '{}').totalMs, 145);
    assert.equal(JSON.parse(sample.auditJson ?? '{}').role, 'coding/scout');
    assert.equal(JSON.parse(sample.routePayloadJson ?? '{}').agentVersion, '1.4.0');
    assert.ok(!('task' in sample));
    assert.ok(!('requestJson' in sample));
    assert.ok(!('sourceWorkspace' in sample));
    const serialized = JSON.stringify(page);
    assert.ok(!serialized.includes('PRIVATE_TASK_BODY'));
    assert.ok(!serialized.includes('PRIVATE_REQUEST_BODY'));
    assert.ok(!serialized.includes('PRIVATE_REQUEST_SECRET'));
    assert.ok(!serialized.includes('PRIVATE_ROUTE_SECRET'));
  });

  it('caps sample reads, reports truncation and rejects an invalid date filter', () => {
    createTask('run_quality_page_a', true);
    createTask('run_quality_page_b', true);
    const page = store.listAgentQualitySamples(new Date(Date.now() - 60_000).toISOString(), 1);
    assert.equal(page.samples.length, 1);
    assert.equal(page.truncated, true);
    assert.throws(() => store.listAgentQualitySamples('not-a-date', 10), /Invalid Agent quality report window/);
  });
});
