import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

describe('P11.4 Agent workflow SQLite persistence', () => {
  let root: string;
  let store: StateStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-agent-workflow-store-'));
    store = new StateStore(path.join(root, 'state.sqlite'), path.join(root, 'runs'));
  });

  afterEach(async () => {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('creates and queries a durable workflow with a canonical created event', () => {
    const created = store.createAgentWorkflow({
      workflowId: 'wf_test_create_01',
      batchId: 'awb_test_create_01',
      spec: { version: 1, nodes: [{ id: 'prepare' }] },
      result: { version: 1, cancelRequested: false, nodes: { prepare: { status: 'pending', runId: null } } },
      maxParallel: 2,
    });
    assert.equal(created.status, 'queued');
    assert.equal((JSON.parse(created.resultJson ?? '{}') as { nodes?: { prepare?: { status?: string } } }).nodes?.prepare?.status, 'pending');
    assert.equal(created.maxParallel, 2);
    assert.equal(store.getAgentWorkflow('wf_test_create_01')?.batchId, 'awb_test_create_01');
    assert.equal(store.listAgentWorkflows(10).length, 1);
    const events = store.getAgentWorkflowEvents('wf_test_create_01');
    assert.equal(events[0]?.eventType, 'workflow_created');
  });

  it('cursor-paginates workflow events and redacts sensitive payload fields', () => {
    store.createAgentWorkflow({ workflowId: 'wf_test_events_01', batchId: 'awb_test_events_01', spec: {}, maxParallel: 1 });
    store.appendAgentWorkflowEvent('wf_test_events_01', 'node_started', { nodeId: 'first', api_key: 'never-store-this-secret' });
    store.appendAgentWorkflowEvent('wf_test_events_01', 'node_finished', { nodeId: 'first', status: 'succeeded' });
    const first = store.getAgentWorkflowEvents('wf_test_events_01', 2, 0);
    const next = store.getAgentWorkflowEvents('wf_test_events_01', 2, first.at(-1)?.id ?? 0);
    assert.equal(first.length, 2);
    assert.equal(next.length, 1);
    assert.ok(!JSON.stringify(first).includes('never-store-this-secret'));
  });

  it('persists result/status changes and clears finishedAt when explicitly resumed', () => {
    store.createAgentWorkflow({ workflowId: 'wf_test_update_01', batchId: 'awb_test_update_01', spec: { version: 1 }, maxParallel: 1 });
    const running = store.updateAgentWorkflow('wf_test_update_01', 'running', { result: { nodes: { prepare: { status: 'running' } } } });
    assert.equal(running?.status, 'running');
    const partial = store.updateAgentWorkflow('wf_test_update_01', 'partial', { errorCode: 'workflow_interrupted_no_replay' });
    assert.equal(partial?.status, 'partial');
    assert.ok(partial?.finishedAt);
    const resumed = store.updateAgentWorkflow('wf_test_update_01', 'running');
    assert.equal(resumed?.status, 'running');
    assert.equal(resumed?.finishedAt, null);
  });

  it('marks interrupted queued/running workflows partial without replay and idempotently', () => {
    store.createAgentWorkflow({ workflowId: 'wf_test_recovery_01', batchId: 'awb_test_recovery_01', spec: {}, maxParallel: 1 });
    store.updateAgentWorkflow('wf_test_recovery_01', 'running');
    assert.equal(store.recoverInterruptedAgentWorkflows(), 1);
    const recovered = store.getAgentWorkflow('wf_test_recovery_01');
    assert.equal(recovered?.status, 'partial');
    assert.equal(recovered?.errorCode, 'workflow_interrupted_no_replay');
    const recoveryEvent = store.getAgentWorkflowEvents('wf_test_recovery_01').find((event) => event.eventType === 'workflow_recovered_interrupted');
    assert.equal(recoveryEvent?.payload['replay'], false);
    assert.equal(recoveryEvent?.payload['action'], 'explicit_resume_required');
    assert.equal(store.recoverInterruptedAgentWorkflows(), 0);
  });

  it('rejects unsafe IDs and maxParallel outside the hard bound', () => {
    assert.throws(() => store.createAgentWorkflow({ workflowId: '../bad', batchId: 'batch', spec: {}, maxParallel: 1 }), /Unsafe/);
    assert.throws(() => store.createAgentWorkflow({ workflowId: 'wf_bad_parallel', batchId: 'batch', spec: {}, maxParallel: 9 }), /maxParallel/);
  });
});
