import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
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

  it('persists Tenant ownership and filters workflow listings without exposing legacy workflows', () => {
    store.createAgentWorkflow({
      workflowId: 'wf_team_a_owner', batchId: 'awb_team_a_owner', tenantId: 'team-a',
      spec: { version: 1 }, maxParallel: 1,
    });
    store.createAgentWorkflow({
      workflowId: 'wf_team_b_owner', batchId: 'awb_team_b_owner', tenantId: 'team-b',
      spec: { version: 1 }, maxParallel: 1,
    });
    store.createAgentWorkflow({
      workflowId: 'wf_legacy_owner', batchId: 'awb_legacy_owner',
      spec: { version: 1 }, maxParallel: 1,
    });

    assert.equal(store.getAgentWorkflow('wf_team_a_owner')?.tenantId, 'team-a');
    assert.equal(store.getAgentWorkflow('wf_team_b_owner')?.tenantId, 'team-b');
    assert.equal(store.getAgentWorkflow('wf_legacy_owner')?.tenantId, null);
    assert.deepEqual(
      store.listAgentWorkflows(50, 'team-a').map((workflow) => workflow.workflowId),
      ['wf_team_a_owner'],
    );
    assert.deepEqual(
      store.listAgentWorkflows(50, 'team-b').map((workflow) => workflow.workflowId),
      ['wf_team_b_owner'],
    );
    const globalIds = store.listAgentWorkflows(50).map((workflow) => workflow.workflowId);
    assert.ok(globalIds.includes('wf_team_a_owner'));
    assert.ok(globalIds.includes('wf_team_b_owner'));
    assert.ok(globalIds.includes('wf_legacy_owner'));
  });

  it('migrates a legacy Agent Workflow table without assigning a Tenant owner', () => {
    const legacyDbPath = path.join(root, 'legacy-workflows.sqlite');
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE agent_workflows (
        workflow_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        status TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        max_parallel INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
    `);
    legacyDb.prepare(`
      INSERT INTO agent_workflows (
        workflow_id, batch_id, status, spec_json, result_json, error_code,
        max_parallel, created_at, updated_at, finished_at
      ) VALUES (?, ?, 'queued', '{}', NULL, NULL, 1, ?, ?, NULL)
    `).run('wf_legacy_migration_01', 'awb_legacy_migration_01', new Date().toISOString(), new Date().toISOString());
    legacyDb.close();

    const migratedStore = new StateStore(legacyDbPath, path.join(root, 'legacy-runs'));
    try {
      assert.equal(migratedStore.getAgentWorkflow('wf_legacy_migration_01')?.tenantId, null);
    } finally {
      migratedStore.close();
    }

    const verifyDb = new DatabaseSync(legacyDbPath);
    try {
      const columns = verifyDb.prepare('PRAGMA table_info(agent_workflows)').all() as Array<{ name: string }>;
      assert.ok(columns.some((column) => column.name === 'tenant_id'));
      const indexes = verifyDb.prepare('PRAGMA index_list(agent_workflows)').all() as Array<{ name: string }>;
      assert.ok(indexes.some((index) => index.name === 'idx_agent_workflows_tenant_created'));
    } finally {
      verifyDb.close();
    }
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
