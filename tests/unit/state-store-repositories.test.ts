import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AgentWorkflowRepository } from '../../dispatcher/core/store/agent-workflow-repository.js';
import { ArtifactStore } from '../../dispatcher/core/store/artifact-store.js';
import { MetricsRepository } from '../../dispatcher/core/store/metrics-repository.js';
import { OperationsRepository } from '../../dispatcher/core/store/operations-repository.js';
import { initializeStateStoreSchema } from '../../dispatcher/core/store/schema.js';
import { SessionRepository } from '../../dispatcher/core/store/session-repository.js';
import {
  withImmediateTransaction,
  withSavepoint,
} from '../../dispatcher/core/store/sqlite-helpers.js';
import { TaskRepository } from '../../dispatcher/core/store/task-repository.js';
import { WorkflowRepository } from '../../dispatcher/core/store/workflow-repository.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowVersionRecord,
  WorkflowDefinitionRecord,
} from '../../dispatcher/core/workflow-platform-hook.js';

const EXPECTED_TABLES = [
  'tasks',
  'agent_context_entries',
  'task_events',
  'operations_events',
  'operations_event_state',
  'operations_incidents',
  'operations_incident_state',
  'operation_proposals',
  'operation_runbook_executions',
  'metric_samples',
  'metric_sample_state',
  'agent_workflows',
  'agent_workflow_events',
  'agent_registry_events',
  'workflow_catalog_versions',
  'workflow_catalog_events',
  'workflow_runs',
  'workflow_run_events',
  'workflow_artifacts',
  'sessions',
];

function makeMinimalWorkflowDef(workflowId: string): WorkflowDefinitionRecord {
  return {
    schemaVersion: 1,
    workflowId,
    name: 'Test Workflow',
    owner: 'local',
    description: 'Repository unit test workflow',
    tags: ['test'],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read' },
    compatibility: {},
    placement: {
      scope: 'fleet_portable',
      strategy: 'single_node',
    },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'step_1',
        kind: 'worker_tool',
        dependsOn: [],
        toolName: 'sys_info',
      },
    ],
    edges: [],
  };
}

describe('StateStore Batch 1 modular repositories & SQLite helpers', () => {
  let tmpDir: string;
  let db: DatabaseSync;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-store-repos-'));
    db = new DatabaseSync(path.join(tmpDir, 'state.sqlite'));
    initializeStateStoreSchema(db);
  });

  afterEach(async () => {
    db.close();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('initializes all tables idempotently via initializeStateStoreSchema', () => {
    // Calling a second time must be completely idempotent.
    initializeStateStoreSchema(db);

    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as unknown as Array<{ name: string }>;
    const tableNames = new Set(rows.map((row) => row.name));
    for (const expected of EXPECTED_TABLES) {
      assert.ok(tableNames.has(expected), `Expected SQLite table '${expected}' to exist`);
    }
  });

  it('provides atomic commit/rollback for withImmediateTransaction and nested withSavepoint', () => {
    db.exec('CREATE TABLE tx_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');

    const committed = withImmediateTransaction(db, () => {
      db.prepare('INSERT INTO tx_probe (id, label) VALUES (?, ?)').run(1, 'outer-ok');
      return 'done';
    });
    assert.equal(committed, 'done');

    assert.throws(() => {
      withImmediateTransaction(db, () => {
        db.prepare('INSERT INTO tx_probe (id, label) VALUES (?, ?)').run(2, 'must-rollback');
        throw new Error('simulated_tx_failure');
      });
    }, /simulated_tx_failure/);

    // Nested savepoint rollback inside an outer transaction preserves outer work.
    withImmediateTransaction(db, () => {
      db.prepare('INSERT INTO tx_probe (id, label) VALUES (?, ?)').run(3, 'outer-kept');
      assert.throws(() => {
        withSavepoint(db, 'inner_sp_1', () => {
          db.prepare('INSERT INTO tx_probe (id, label) VALUES (?, ?)').run(4, 'inner-rolled-back');
          throw new Error('simulated_sp_failure');
        });
      }, /simulated_sp_failure/);
      withSavepoint(db, 'inner_sp_2', () => {
        db.prepare('INSERT INTO tx_probe (id, label) VALUES (?, ?)').run(5, 'inner-committed');
      });
    });

    assert.throws(
      () => withSavepoint(db, 'bad; DROP TABLE tx_probe; --', () => undefined),
      /Invalid SQLite savepoint name/,
    );

    const rows = (
      db
        .prepare('SELECT id, label FROM tx_probe ORDER BY id ASC')
        .all() as unknown as Array<{ id: number; label: string }>
    ).map((r) => ({ id: r.id, label: r.label }));
    assert.deepEqual(rows, [
      { id: 1, label: 'outer-ok' },
      { id: 3, label: 'outer-kept' },
      { id: 5, label: 'inner-committed' },
    ]);
  });

  it('persists, queries, coalesces, and prunes samples via MetricsRepository', () => {
    const repo = new MetricsRepository(db, {
      retentionDays: 30,
      maxSamples: 1000,
      gaugeSampleIntervalMs: 60_000,
    });
    const nowIso = new Date().toISOString();
    const outcomes = repo.appendMetricSamples([
      {
        schemaVersion: 1,
        name: 'task.runtime_ms',
        kind: 'gauge',
        value: 255,
        unit: 'milliseconds',
        subject: { kind: 'task', id: 'run_metrics_1' },
        sampledAt: nowIso,
        source: 'dispatcher',
        confidence: 'measured',
        attribution: 'direct',
        freshnessTtlMs: 30_000,
      },
      {
        schemaVersion: 1,
        name: 'task.runtime_ms',
        kind: 'gauge',
        value: 312,
        unit: 'milliseconds',
        subject: { kind: 'task', id: 'run_metrics_1' },
        sampledAt: nowIso,
        source: 'dispatcher',
        confidence: 'measured',
        attribution: 'direct',
        freshnessTtlMs: 30_000,
      },
      { invalid: true },
    ]);

    assert.equal(outcomes[0]?.status, 'inserted');
    assert.equal(outcomes[1]?.status, 'coalesced');
    assert.equal(outcomes[2]?.status, 'rejected');

    const latest = repo.listLatestMetricSamples({
      name: 'task.runtime_ms',
      subjectKind: 'task',
      subjectId: 'run_metrics_1',
    });
    assert.equal(latest.length, 1);
    assert.equal(latest[0]?.sample.value, 312);

    const prune = repo.pruneMetricSamples(Date.now() + 31 * 24 * 60 * 60 * 1000);
    assert.equal(prune.expiredDeleted, 1);
    assert.equal(repo.listMetricSamples().length, 0);
  });

  it('manages agent registry audits and agent DAG workflows via AgentWorkflowRepository', () => {
    const repo = new AgentWorkflowRepository(db);

    const ev = repo.appendAgentRegistryEvent({
      agentId: 'custom_scout',
      action: 'release_registered',
      actor: 'local_operator',
      toVersion: '1.0.0',
      reason: 'initial registration',
      payload: { source: 'unit-test' },
    });
    assert.equal(ev.agentId, 'custom_scout');
    assert.equal(repo.getAgentRegistryEvents('custom_scout').events.length, 1);

    const wf = repo.createAgentWorkflow({
      workflowId: 'awf_test_1',
      batchId: 'batch_1',
      tenantId: 'tenant-a',
      spec: { nodes: [{ id: 'n1' }] },
      maxParallel: 2,
    });
    assert.equal(wf.status, 'queued');

    const running = repo.updateAgentWorkflow('awf_test_1', 'running', {
      result: { step: 1 },
    });
    assert.equal(running?.status, 'running');
    assert.equal(repo.listAgentWorkflows(10, 'tenant-a').length, 1);
    assert.equal(repo.listAgentWorkflows(10, 'tenant-b').length, 0);

    repo.appendAgentWorkflowEvent('awf_test_1', 'node_started', { nodeId: 'n1' });
    assert.ok(repo.getAgentWorkflowEvents('awf_test_1').length >= 2);

    const recovered = repo.recoverInterruptedAgentWorkflows();
    assert.equal(recovered, 1);
    assert.equal(repo.getAgentWorkflow('awf_test_1')?.status, 'partial');
  });

  it('manages P15 workflow catalog versions, audit events, and artifacts via WorkflowRepository', () => {
    const repo = new WorkflowRepository(db);
    const now = new Date().toISOString();

    const v1: PersistedWorkflowVersionRecord = {
      schemaVersion: 1,
      workflowId: 'wf_demo',
      version: '1.0.0',
      state: 'published',
      active: true,
      tenantId: 'tenant-a',
      definition: makeMinimalWorkflowDef('wf_demo'),
      definitionHash: 'a'.repeat(64),
      createdAt: now,
      updatedAt: now,
      publishedAt: now,
    };
    const v2: PersistedWorkflowVersionRecord = {
      ...v1,
      version: '1.1.0',
      active: false,
      definitionHash: 'b'.repeat(64),
    };

    repo.upsertWorkflowCatalogVersion(v1);
    repo.upsertWorkflowCatalogVersion(v2);
    assert.equal(repo.getActiveWorkflowCatalogVersion('wf_demo')?.version, '1.0.0');

    repo.setActiveWorkflowCatalogVersion('wf_demo', '1.1.0');
    assert.equal(repo.getActiveWorkflowCatalogVersion('wf_demo')?.version, '1.1.0');
    assert.equal(repo.listWorkflowCatalogVersions('wf_demo', 'tenant-a').length, 2);

    const auditId = repo.appendWorkflowCatalogEvent({
      workflowId: 'wf_demo',
      version: '1.1.0',
      action: 'published',
      fromState: 'draft',
      toState: 'published',
      actor: 'tester',
      reason: 'promote v1.1.0',
      recordedAt: now,
    });
    assert.ok(auditId > 0);
    assert.equal(repo.getWorkflowCatalogEvents('wf_demo').length, 1);

    const artifact: PersistedWorkflowArtifactRecord = {
      schemaVersion: 1,
      artifactId: 'art_demo_1',
      role: 'deliverable',
      uri: 'kdk://artifacts/art_demo_1',
      sha256: 'c'.repeat(64),
      sizeBytes: 128,
      mimeType: 'text/plain',
      producer: { nodeId: 'kdk-hub', workerToolName: 'sys_info' },
      workflowId: 'wf_demo',
      runId: 'wfrun_1',
      stageId: 'step_1',
      version: 1,
      retentionClass: 'standard',
      tenantId: 'tenant-a',
      dataPolicy: 'local_only',
      trustZone: 'private_lan',
      parentArtifactIds: [],
      validationEvidenceIds: [],
      createdAt: now,
    };
    repo.putWorkflowArtifact(artifact);
    assert.equal(repo.getWorkflowArtifact('art_demo_1')?.uri, 'kdk://artifacts/art_demo_1');
    assert.equal(repo.listWorkflowArtifacts({ workflowId: 'wf_demo', tenantId: 'tenant-a' }).length, 1);
  });

  it('manages sessions, tenant scoping, and transcripts via SessionRepository', async () => {
    const convPath = path.join(tmpDir, 'conv-run_1.md');
    await fsp.writeFile(convPath, '# Transcript\nHello from session repo\n', 'utf8');

    const repo = new SessionRepository(db, {
      nodeId: 'kdk-hub',
      getConversationLogPath: () => convPath,
    });

    const created = repo.createSession({
      title: 'Sprint Review Session',
      workMode: 'session',
      tenantId: 'tenant-a',
      tags: ['review', 'p18'],
      pinned: true,
    });
    assert.equal(created.title, 'Sprint Review Session');
    assert.equal(created.pinned, true);
    assert.equal(repo.getSession(created.sessionId, 'tenant-a')?.sessionId, created.sessionId);
    assert.equal(repo.getSession(created.sessionId, 'tenant-b'), null);

    const updated = repo.updateSession(
      created.sessionId,
      { title: 'Updated Sprint Session', archived: false },
      'tenant-a',
    );
    assert.equal(updated?.title, 'Updated Sprint Session');
    assert.equal(repo.listSessions({ tenantId: 'tenant-a', pinned: true }).length, 1);

    const transcript = repo.readSessionTranscript('run_1');
    assert.ok(transcript?.includes('Hello from session repo'));

    const del = repo.deleteSession(created.sessionId, 'tenant-a');
    assert.equal(del.deleted, true);
    assert.equal(repo.getSession(created.sessionId, 'tenant-a'), null);
  });

  it('records operations events, classifies incidents, and supports ack/resolve/prune via OperationsRepository', () => {
    const opsRepo = new OperationsRepository(db, {
      nodeId: 'kdk-hub',
      retentionDays: 30,
      maxEvents: 5000,
    });

    const recorded = opsRepo.recordOperationsEvent({
      sourceEventType: 'node_unreachable',
      nodeId: 'kdk-hub',
      resource: { kind: 'node', id: 'tokyo-vps' },
      details: { reason: 'timeout' },
    });
    assert.equal(recorded.eventType, 'node.unreachable');
    assert.equal(opsRepo.getOperationsEventCount(), 1);

    const latest = opsRepo.listLatestOperationsEvents(10);
    assert.equal(latest.length, 1);
    assert.equal(latest[0]?.event.resource.id, 'tokyo-vps');

    const incidents = opsRepo.listOperationsIncidents({ status: 'open' });
    assert.equal(incidents.items.length, 1);
    const incidentId = incidents.items[0]!.id;

    const acked = opsRepo.acknowledgeOperationsIncident(incidentId, 'operator-1');
    assert.equal(acked?.status, 'acknowledged');

    const resolved = opsRepo.resolveOperationsIncident(incidentId, 'operator-1', 'fixed');
    assert.equal(resolved?.status, 'resolved');

    const pruned = opsRepo.pruneOperationsEvents(Date.now() + 31 * 24 * 60 * 60 * 1000);
    assert.equal(pruned.expiredDeleted, 1);
    assert.equal(opsRepo.getOperationsEventCount(), 0);
  });

  it('writes redacted artifacts, paginates chunks, and reconciles event mirrors via ArtifactStore', async () => {
    const runsDir = path.join(tmpDir, 'runs');
    const outputsDir = path.join(tmpDir, 'outputs');
    const conversationsDir = path.join(tmpDir, 'conversations');
    const recordedEvents: Array<{ runId: string; eventType: string }> = [];

    const artifactStore = new ArtifactStore(db, {
      runsDir,
      outputsDir,
      conversationsDir,
      eventMirrorMaxFileBytes: 1024 * 1024,
      eventMirrorRotateCount: 2,
      eventMirrorCompress: false,
      getTask: () => null,
      appendEvent: (runId, eventType) => {
        recordedEvents.push({ runId, eventType });
      },
      appendMetricSamples: () => [],
    });

    const dirs = artifactStore.ensureRunDirs('run_art_1');
    assert.ok(dirs.artifactsDir.endsWith(path.join('run_art_1', 'artifacts')));

    const entry = await artifactStore.writeArtifact(
      'run_art_1',
      'report.md',
      'line1-hello\nline2-world\n',
      'text/markdown; charset=utf-8',
    );
    assert.equal(entry.name, 'report.md');
    assert.equal(entry.sha256.length, 64);

    const chunk1 = await artifactStore.readArtifactChunk('run_art_1', 'report.md', 0, 12);
    assert.equal(chunk1.content, 'line1-hello\n');
    assert.equal(chunk1.eof, false);

    const chunk2 = await artifactStore.readArtifactChunk('run_art_1', 'report.md', 12, 64);
    assert.equal(chunk2.content, 'line2-world\n');
    assert.equal(chunk2.eof, true);

    const repair = artifactStore.reconcileEventMirrors();
    assert.equal(repair.failed, 0);
    assert.equal(recordedEvents.length, 0);
  });

  it('manages task lifecycle, events, scoped context entries, and trace queries via TaskRepository', () => {
    const runsDir = path.join(tmpDir, 'runs');
    const outputsDir = path.join(tmpDir, 'outputs');
    const conversationsDir = path.join(tmpDir, 'conversations');
    const metricsRepo = new MetricsRepository(db, {
      retentionDays: 30,
      maxSamples: 1000,
      gaugeSampleIntervalMs: 60_000,
    });
    const operationsRepo = new OperationsRepository(db, {
      nodeId: 'kdk-hub',
      retentionDays: 30,
      maxEvents: 5000,
    });

    let taskRepo!: TaskRepository;
    const artifactStore = new ArtifactStore(db, {
      runsDir,
      outputsDir,
      conversationsDir,
      eventMirrorMaxFileBytes: 1024 * 1024,
      eventMirrorRotateCount: 2,
      eventMirrorCompress: false,
      getTask: (runId) => taskRepo.getTask(runId),
      appendEvent: (runId, eventType, payload, opts) =>
        taskRepo.appendEvent(runId, eventType, payload, opts),
      appendMetricSamples: (samples) => metricsRepo.appendMetricSamples(samples),
    });
    taskRepo = new TaskRepository(db, {
      nodeId: 'kdk-hub',
      artifactStore,
      operationsRepo,
      metricsRepo,
    });

    const created = taskRepo.createTask({
      runId: 'run_repo_1',
      batchId: 'batch_repo',
      role: 'general/tool_runner',
      task: 'Inspect repository status',
      requestJson: JSON.stringify({ task: 'Inspect repository status' }),
      affinityKey: 'default',
      priority: 5,
      auditContext: {
        traceId: 'trace_repo_1',
        correlationId: 'corr_repo_1',
        initiator: 'local_api',
        initiatorId: 'cli-user',
        tenantId: 'tenant-a',
        platformOperator: false,
        originNodeId: 'kdk-hub',
        parentRunId: null,
      },
      maxRetries: 1,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });
    assert.equal(created.status, 'queued');
    assert.equal(taskRepo.getTask('run_repo_1')?.role, 'general/tool_runner');

    const succeeded = taskRepo.transitionStatus('run_repo_1', 'succeeded', {
      summary: 'Completed cleanly',
    });
    assert.equal(succeeded?.status, 'succeeded');
    assert.equal(taskRepo.countByStatus()['succeeded'], 1);

    taskRepo.appendEvent('run_repo_1', 'custom_checkpoint', { step: 1 });
    assert.equal(taskRepo.hasEvent('run_repo_1', 'custom_checkpoint'), true);
    assert.ok(taskRepo.getEvents('run_repo_1').length >= 2);
    assert.equal(taskRepo.getTraceRuns('trace_repo_1').length, 1);
    assert.ok(taskRepo.getTraceEvents('trace_repo_1').length >= 2);

    taskRepo.putContextEntry({
      id: 'ctx_1',
      scope: 'task',
      runId: 'run_repo_1',
      tenantId: 'tenant-a',
      provenance: {
        sourceKind: 'agent',
        producerId: 'unit-test',
        createdAt: new Date().toISOString(),
        sourceRunId: 'run_repo_1',
      },
      payload: {
        kind: 'state_kv',
        key: 'summary_note',
        value: 'ok',
      },
    });
    assert.equal(taskRepo.listContextEntries({ runId: 'run_repo_1' }).length, 1);
    assert.equal(taskRepo.deleteContextEntry('ctx_1', 'tenant-a'), true);
    assert.equal(taskRepo.listContextEntries({ runId: 'run_repo_1' }).length, 0);
  });
});
