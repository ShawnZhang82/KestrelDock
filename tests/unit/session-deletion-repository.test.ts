import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';
import { initializeStateStoreSchema } from '../../dispatcher/core/store/schema.js';
import { SessionRepository } from '../../dispatcher/core/store/session-repository.js';
import { WorkflowRepository } from '../../dispatcher/core/store/workflow-repository.js';

let db: DatabaseSync;
let sessions: SessionRepository;
let workflows: WorkflowRepository;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  initializeStateStoreSchema(db);
  sessions = new SessionRepository(db, {
    nodeId: 'node-test',
    getConversationLogPath: (runId) => `/tmp/${runId}.md`,
  });
  workflows = new WorkflowRepository(db);
});

afterEach(() => {
  db.close();
});

function createSession(sessionId = 'sess_test', tenantId = 'tenant-a'): void {
  sessions.createSession({ sessionId, title: 'Deletion test', tenantId });
}

function addTask(runId: string, sessionId = 'sess_test', tenantId = 'tenant-a'): void {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO tasks (
    run_id, role, status, task, request_json, affinity_key, source_workspace,
    timeout_seconds, created_at, updated_at, audit_context_json, session_id
  ) VALUES (?, 'general/tool_runner', 'succeeded', 'test', '{}', '', '/tmp', 60, ?, ?, ?, ?)`)
    .run(runId, now, now, JSON.stringify({ tenantId }), sessionId);
  db.prepare("INSERT INTO task_events (run_id, ts, event_type, payload_json) VALUES (?, ?, 'done', '{}')")
    .run(runId, now);
}

function count(table: string, column: string, value: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`).get(value) as { count: number };
  return Number(row.count);
}

function addRunScopedRows(runId: string): void {
  db.prepare(`INSERT INTO agent_context_entries (
    id, scope, tenant_id, run_id, priority, provenance_json, payload_json, created_at
  ) VALUES ('ctx_' || ?, 'task', 'tenant-a', ?, 1, '{}', '{}', ?)`)
    .run(runId, runId, new Date().toISOString());
  db.prepare(`INSERT INTO metric_samples (
    schema_version, name, kind, value, unit, subject_kind, subject_id,
    sampled_at, sampled_at_ms, source, confidence, attribution
  ) VALUES (1, 'task.duration', 'counter', 1, 'seconds', 'task', ?, ?, 1, 'worker', 'measured', 'direct')`)
    .run(runId, new Date().toISOString());
}

test('cleanup detaches every task and preserves tasks and events', () => {
  createSession();
  addTask('run_1');
  addTask('run_2');

  const result = sessions.deleteSessionOwnedData('sess_test', 'cleanup', 'tenant-a', ['run_1', 'run_2']);

  assert.deepEqual(result, { deleted: true, sessionId: 'sess_test', taskCount: 2 });
  assert.equal(sessions.getSession('sess_test', 'tenant-a'), null);
  assert.equal(count('tasks', 'session_id', ''), 2);
  assert.equal(count('task_events', 'run_id', 'run_1'), 1);
  assert.equal(count('task_events', 'run_id', 'run_2'), 1);
});

test('permanent mode deletes session-owned rows and cascades events', () => {
  createSession();
  addTask('run_1');
  addTask('run_2');
  createSession('sess_other');
  addTask('run_other', 'sess_other');

  const result = sessions.deleteSessionOwnedData('sess_test', 'all', 'tenant-a', ['run_1', 'run_2']);

  assert.deepEqual(result, { deleted: true, sessionId: 'sess_test', taskCount: 2 });
  assert.equal(count('tasks', 'run_id', 'run_1'), 0);
  assert.equal(count('tasks', 'run_id', 'run_2'), 0);
  assert.equal(count('task_events', 'run_id', 'run_1'), 0);
  assert.equal(count('task_events', 'run_id', 'run_2'), 0);
  assert.equal(count('tasks', 'run_id', 'run_other'), 1);
  assert.equal(count('task_events', 'run_id', 'run_other'), 1);
});

test('permanent mode removes task metrics and run-scoped agent context', () => {
  createSession();
  addTask('run_1');
  addRunScopedRows('run_1');
  createSession('sess_other');
  addTask('run_other', 'sess_other');
  addRunScopedRows('run_other');

  sessions.deleteSessionOwnedData('sess_test', 'all', 'tenant-a', ['run_1']);

  assert.equal(count('agent_context_entries', 'run_id', 'run_1'), 0);
  assert.equal(count('metric_samples', 'subject_id', 'run_1'), 0);
  assert.equal(count('agent_context_entries', 'run_id', 'run_other'), 1);
  assert.equal(count('metric_samples', 'subject_id', 'run_other'), 1);
});

test('tenant mismatch returns deleted=false without changing rows', () => {
  createSession();
  addTask('run_1');

  const result = sessions.deleteSessionOwnedData('sess_test', 'all', 'tenant-b', ['run_1']);

  assert.deepEqual(result, { deleted: false, sessionId: 'sess_test', taskCount: 0 });
  assert.equal(sessions.getSession('sess_test', 'tenant-a')?.sessionId, 'sess_test');
  assert.equal(count('tasks', 'session_id', 'sess_test'), 1);
  assert.equal(count('task_events', 'run_id', 'run_1'), 1);
});

test('101 tasks are all loaded and detached', () => {
  createSession();
  const runIds: string[] = [];
  for (let index = 1; index <= 101; index += 1) {
    const runId = `run_${String(index).padStart(3, '0')}`;
    runIds.push(runId);
    addTask(runId);
  }

  assert.equal(sessions.listAllTasksForSession('sess_test', 'tenant-a').length, 101);
  const result = sessions.deleteSessionOwnedData('sess_test', 'cleanup', 'tenant-a', runIds);

  assert.equal(result.taskCount, 101);
  assert.equal(count('tasks', 'session_id', ''), 101);
});

test('session_changed rolls back when expected run IDs differ', () => {
  createSession();
  addTask('run_1');

  assert.throws(
    () => sessions.deleteSessionOwnedData('sess_test', 'all', 'tenant-a', ['run_stale']),
    /session_changed/,
  );

  assert.equal(sessions.getSession('sess_test', 'tenant-a')?.sessionId, 'sess_test');
  assert.equal(count('tasks', 'session_id', 'sess_test'), 1);
  assert.equal(count('task_events', 'run_id', 'run_1'), 1);
});

test('legacy deleteSession remains index-only', () => {
  createSession();
  addTask('run_1');

  const result = sessions.deleteSession('sess_test', 'tenant-a');

  assert.equal(result.deleted, true);
  assert.equal(count('tasks', 'run_id', 'run_1'), 1);
  assert.equal(count('tasks', 'session_id', ''), 1);
  assert.equal(count('task_events', 'run_id', 'run_1'), 1);
});

test('workflow reference projection exposes only stable reference metadata', () => {
  const now = new Date().toISOString();
  workflows.putWorkflowArtifact({
    schemaVersion: 1,
    artifactId: 'art_1',
    role: 'deliverable',
    uri: 'kdk://tasks/run_1/artifacts/report.txt',
    sha256: 'a'.repeat(64),
    sizeBytes: 10,
    mimeType: 'text/plain',
    producer: { nodeId: 'node-test', workerToolName: 'writer' },
    workflowId: 'wf_1',
    runId: 'wf_run_1',
    stageId: 'stage_1',
    version: 1,
    retentionClass: 'standard',
    tenantId: 'tenant-a',
    dataPolicy: 'local_only',
    trustZone: 'private_lan',
    strictLocalOnly: false,
    parentArtifactIds: [],
    validationEvidenceIds: [],
    createdAt: now,
  });

  assert.deepEqual(workflows.listWorkflowArtifactReferences(), [
    {
      artifactId: 'art_1',
      runId: 'wf_run_1',
      uri: 'kdk://tasks/run_1/artifacts/report.txt',
      tenantId: 'tenant-a',
    },
  ]);
});
