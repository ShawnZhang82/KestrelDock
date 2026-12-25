import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadConfig, type LoadedConfig } from '../../dispatcher/core/config.js';
import { LifecycleManager } from '../../dispatcher/core/lifecycle-manager.js';
import { SessionDeletionError, SessionDeletionService } from '../../dispatcher/core/session-deletion-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { TaskRecord, TaskStatus } from '../../dispatcher/core/types.js';

let tmpDir = '';
let config: LoadedConfig;
let stateStore: StateStore;
let lifecycleManager: LifecycleManager;
let service: SessionDeletionService;
let workspaceFile: string;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-session-delete-'));
  const base = loadConfig({ projectRoot: process.cwd() });
  const paths = {
    ...base.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    projectsDir: path.join(tmpDir, 'projects'),
    projectsFile: path.join(tmpDir, 'projects.yaml'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    backendsFile: path.join(tmpDir, 'backends.yaml'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };
  config = { ...base, paths };
  stateStore = new StateStore(paths.sqliteDb, paths.runsDir, {
    outputsDir: paths.outputsDir,
    conversationsDir: paths.conversationsDir,
    nodeId: 'node-local',
  });
  lifecycleManager = new LifecycleManager({ config, stateStore });
  service = new SessionDeletionService({ config, stateStore, localNodeId: 'node-local', lifecycleManager });
  await fsp.mkdir(path.join(tmpDir, 'workspace'), { recursive: true });
  workspaceFile = path.join(tmpDir, 'workspace', 'source.txt');
  await fsp.writeFile(workspaceFile, 'user source', 'utf8');
});

afterEach(async () => {
  stateStore.close();
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

function createSession(sessionId = 'sess_test', defaultNodeId = 'node-local'): void {
  stateStore.createSession({ sessionId, title: 'Disposable session', tenantId: 'tenant-a', defaultNodeId });
}

function addTask(runId: string, sessionId = 'sess_test', status: TaskStatus = 'succeeded'): TaskRecord {
  stateStore.createTask({
    runId,
    batchId: null,
    role: 'general/tool_runner',
    task: `task ${runId}`,
    requestJson: '{}',
    affinityKey: 'test',
    priority: 0,
    maxRetries: 0,
    timeoutSeconds: 30,
    sourceWorkspace: path.join(tmpDir, 'workspace'),
    auditContext: {
      traceId: `trace_${runId}`,
      correlationId: `corr_${runId}`,
      initiator: 'local_api',
      initiatorId: 'test',
      tenantId: 'tenant-a',
      originNodeId: 'node-local',
      parentRunId: null,
    },
  });
  const updated = stateStore.transitionStatus(runId, status, { result: { ok: true } });
  assert.ok(updated);
  stateStore.attachTaskToSession(runId, sessionId);
  return updated;
}

async function addArtifact(runId: string, name = 'report.txt'): Promise<void> {
  const artifact = await stateStore.writeArtifact(runId, name, `contents:${runId}`);
  stateStore.transitionStatus(runId, 'succeeded', { result: { ok: true }, artifacts: [artifact] });
}

test('preview reports complete files and byte counts', async () => {
  createSession();
  addTask('run_1');
  await addArtifact('run_1');

  const preview = service.preview('sess_test', 'cleanup', 'tenant-a');

  assert.ok(preview);
  assert.equal(preview.taskCount, 1);
  assert.equal(preview.deletable, true);
  assert.ok(preview.fileCount >= 4);
  const actualBytes = fs.statSync(stateStore.getRunDir('run_1') + '/request.json').size
    + fs.statSync(stateStore.getRunDir('run_1') + '/result.json').size
    + fs.statSync(stateStore.getRunDir('run_1') + '/artifacts/report.txt').size;
  assert.ok(preview.totalBytes >= actualBytes);
  assert.deepEqual(preview.blockers, []);
});

test('cleanup quarantines run files, mirrors, and transcripts while preserving detached audit rows', async () => {
  createSession();
  addTask('run_1');
  await addArtifact('run_1');
  const runDir = stateStore.getRunDir('run_1');
  const mirror = stateStore.getOutputMirrorPath('run_1', 'report.txt', stateStore.getTask('run_1')?.createdAt);
  const conversation = stateStore.getConversationLogPath('run_1', stateStore.getTask('run_1')?.createdAt);
  assert.equal(fs.existsSync(mirror), true);
  assert.equal(fs.existsSync(conversation), true);

  const result = await service.delete('sess_test', 'cleanup', 'tenant-a');

  assert.equal(result.deleted, true);
  assert.equal(result.taskCount, 1);
  assert.ok(result.quarantineJobId);
  assert.ok(result.quarantinedFileCount >= 5);
  assert.equal(fs.existsSync(path.join(runDir, 'request.json')), false);
  assert.equal(fs.existsSync(path.join(runDir, 'result.json')), false);
  assert.equal(fs.existsSync(path.join(runDir, 'artifacts', 'report.txt')), false);
  assert.equal(fs.existsSync(mirror), false);
  assert.equal(fs.existsSync(conversation), false);
  assert.equal(stateStore.getSession('sess_test', 'tenant-a'), null);
  assert.equal(stateStore.getTask('run_1')?.status, 'succeeded');
  stateStore.syncUnlinkedTasksToSessions('node-local');
  assert.equal(stateStore.getSession('sess_test', 'tenant-a'), null);
  assert.equal(stateStore.getEventCount('run_1') > 0, true);
  assert.equal(await fsp.readFile(workspaceFile, 'utf8'), 'user source');

  const restored = await lifecycleManager.restore(result.quarantineJobId);
  assert.equal(restored.failures.length, 0);
  assert.equal(await fsp.readFile(path.join(runDir, 'artifacts', 'report.txt'), 'utf8'), 'contents:run_1');
});

test('empty sessions delete without a quarantine job', async () => {
  createSession();
  const result = await service.delete('sess_test', 'all', 'tenant-a');
  assert.equal(result.taskCount, 0);
  assert.equal(result.quarantineJobId, null);
  assert.equal(result.quarantinedFileCount, 0);
  assert.equal(stateStore.getSession('sess_test', 'tenant-a'), null);
});

test('101 tasks are fully preflighted and cleaned', async () => {
  createSession();
  for (let index = 1; index <= 101; index += 1) addTask(`run_${String(index).padStart(3, '0')}`);

  const preview = service.preview('sess_test', 'cleanup', 'tenant-a');
  assert.equal(preview?.taskCount, 101);
  const result = await service.delete('sess_test', 'cleanup', 'tenant-a');

  assert.equal(result.taskCount, 101);
  assert.equal(stateStore.listAllTasksForSession('sess_test', 'tenant-a').length, 0);
  assert.equal(stateStore.listAllTasks().length, 101);
  stateStore.syncUnlinkedTasksToSessions('node-local');
  assert.equal(stateStore.getSession('sess_test', 'tenant-a'), null);
});

test('active and pending-approval tasks block before quarantine', async () => {
  createSession();
  addTask('run_active', 'sess_test', 'queued');
  const active = service.preview('sess_test', 'cleanup', 'tenant-a');
  assert.deepEqual(active?.blockers, [{ code: 'active_task', runId: 'run_active' }]);
  await assert.rejects(service.delete('sess_test', 'cleanup', 'tenant-a'), (error: unknown) =>
    error instanceof SessionDeletionError && error.code === 'session_has_blockers');
  assert.equal(fs.existsSync(path.join(stateStore.getRunDir('run_active'), 'request.json')), true);

  stateStore.transitionStatus('run_active', 'succeeded');
  stateStore.updateApproval('run_active', 'pending_approval', null);
  const pending = service.preview('sess_test', 'all', 'tenant-a');
  assert.deepEqual(pending?.blockers, [{ code: 'pending_approval', runId: 'run_active' }]);
  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), /pending approval|blockers/i);
  assert.ok(stateStore.getTask('run_active'));
});

test('remote-pinned sessions block both modes', async () => {
  createSession('sess_remote', 'node-remote');
  addTask('run_remote', 'sess_remote');
  for (const mode of ['cleanup', 'all'] as const) {
    const preview = service.preview('sess_remote', mode, 'tenant-a');
    assert.deepEqual(preview?.blockers, [{ code: 'remote_node' }]);
    await assert.rejects(service.delete('sess_remote', mode, 'tenant-a'), /remote node|blockers/i);
  }
  assert.ok(stateStore.getSession('sess_remote', 'tenant-a'));
  assert.equal(fs.existsSync(path.join(stateStore.getRunDir('run_remote'), 'request.json')), true);
});

test('workflow-referenced artifacts are skipped and remain downloadable', async () => {
  createSession();
  addTask('run_1');
  await addArtifact('run_1');
  stateStore.transitionStatus('run_1', 'succeeded', { artifacts: [] });
  const now = new Date().toISOString();
  stateStore.putWorkflowArtifact({
    schemaVersion: 1,
    artifactId: 'art_shared',
    role: 'deliverable',
    uri: 'kdk://tasks/run_1/artifacts/report.txt',
    sha256: 'a'.repeat(64),
    sizeBytes: 14,
    mimeType: 'text/plain',
    producer: { nodeId: 'node-local', workerToolName: 'writer' },
    workflowId: 'wf_shared',
    runId: 'wf_run_shared',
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
  const artifactPath = path.join(stateStore.getRunDir('run_1'), 'artifacts', 'report.txt');

  const preview = service.preview('sess_test', 'all', 'tenant-a');
  assert.deepEqual(preview?.skippedSharedAssets, [
    { runId: 'run_1', uri: 'kdk://tasks/run_1/artifacts/report.txt', artifactId: 'art_shared' },
  ]);
  const result = await service.delete('sess_test', 'all', 'tenant-a');

  assert.equal(result.skippedSharedAssets.length, 1);
  assert.equal(await fsp.readFile(artifactPath, 'utf8'), 'contents:run_1');
  assert.equal(stateStore.getTask('run_1'), null);
  assert.equal(stateStore.getWorkflowArtifact('art_shared')?.uri, 'kdk://tasks/run_1/artifacts/report.txt');
});

test('missing files are tolerated and counted as absent', async () => {
  createSession();
  addTask('run_1');
  await fsp.rm(path.join(stateStore.getRunDir('run_1'), 'request.json'));
  const before = service.preview('sess_test', 'cleanup', 'tenant-a');
  const runDir = stateStore.getRunDir('run_1');
  const remaining = await fsp.readdir(runDir);
  assert.equal(before?.fileCount, remaining.length);

  const result = await service.delete('sess_test', 'cleanup', 'tenant-a');
  assert.equal(result.deleted, true);
  assert.equal(result.quarantinedFileCount, remaining.length);
});

test('a task attached during quarantine causes session_changed and restores moved files', async () => {
  createSession();
  addTask('run_1');
  const original = lifecycleManager.quarantineSessionFiles.bind(lifecycleManager);
  let attached = false;
  service = new SessionDeletionService({
    config,
    stateStore,
    localNodeId: 'node-local',
    lifecycleManager: {
      quarantineSessionFiles: async (sessionId, files) => {
        const result = await original(sessionId, files);
        if (!attached) {
          attached = true;
          addTask('run_late');
        }
        return result;
      },
      restore: lifecycleManager.restore.bind(lifecycleManager),
      recordSessionDeletion: lifecycleManager.recordSessionDeletion.bind(lifecycleManager),
    },
  });

  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), (error: unknown) =>
    error instanceof SessionDeletionError && error.code === 'session_changed');
  assert.ok(stateStore.getSession('sess_test', 'tenant-a'));
  assert.ok(stateStore.getTask('run_1'));
  assert.ok(stateStore.getTask('run_late'));
  assert.equal(await fsp.readFile(path.join(stateStore.getRunDir('run_1'), 'request.json'), 'utf8'), '{}');
});

test('quarantine failure restores partial moves and leaves the session intact', async () => {
  createSession();
  addTask('run_1');
  const original = lifecycleManager.quarantineSessionFiles.bind(lifecycleManager);
  service = new SessionDeletionService({
    config,
    stateStore,
    localNodeId: 'node-local',
    lifecycleManager: {
      quarantineSessionFiles: async (sessionId, files) => {
        const result = await original(sessionId, files);
        return { ...result, failures: [{ path: 'injected', error: 'injected move failure' }] };
      },
      restore: lifecycleManager.restore.bind(lifecycleManager),
      recordSessionDeletion: lifecycleManager.recordSessionDeletion.bind(lifecycleManager),
    },
  });

  await assert.rejects(service.delete('sess_test', 'cleanup', 'tenant-a'), (error: unknown) =>
    error instanceof SessionDeletionError && error.code === 'quarantine_failed' && Boolean(error.jobId));
  assert.ok(stateStore.getSession('sess_test', 'tenant-a'));
  assert.equal(stateStore.listAllTasksForSession('sess_test', 'tenant-a').length, 1);
  assert.equal(await fsp.readFile(path.join(stateStore.getRunDir('run_1'), 'request.json'), 'utf8'), '{}');
});

test('database failure restores moved files and rethrows session_changed', async () => {
  createSession();
  addTask('run_1');
  stateStore.deleteSessionOwnedData = () => {
    throw new Error('session_changed');
  };

  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), (error: unknown) =>
    error instanceof SessionDeletionError && error.code === 'session_changed');
  assert.ok(stateStore.getSession('sess_test', 'tenant-a'));
  assert.equal(await fsp.readFile(path.join(stateStore.getRunDir('run_1'), 'request.json'), 'utf8'), '{}');
});


test('a task reactivated during quarantine aborts the transaction and restores files', async () => {
  createSession();
  addTask('run_reactivated');
  const original = lifecycleManager.quarantineSessionFiles.bind(lifecycleManager);
  service = new SessionDeletionService({
    config,
    stateStore,
    localNodeId: 'node-local',
    lifecycleManager: {
      quarantineSessionFiles: async (sessionId, files) => {
        const result = await original(sessionId, files);
        stateStore.transitionStatus('run_reactivated', 'retry_wait');
        return result;
      },
      restore: lifecycleManager.restore.bind(lifecycleManager),
      recordSessionDeletion: lifecycleManager.recordSessionDeletion.bind(lifecycleManager),
    },
  });

  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), (error: unknown) =>
    error instanceof SessionDeletionError && error.code === 'session_changed');
  assert.ok(stateStore.getSession('sess_test', 'tenant-a'));
  assert.equal(stateStore.getTask('run_reactivated')?.status, 'retry_wait');
  assert.equal(await fsp.readFile(path.join(stateStore.getRunDir('run_reactivated'), 'request.json'), 'utf8'), '{}');
});

test('session_changed preserves the recovery job and reports partial restore honestly', async () => {
  createSession();
  addTask('run_restore_partial');
  const original = lifecycleManager.quarantineSessionFiles.bind(lifecycleManager);
  let jobId = '';
  stateStore.deleteSessionOwnedData = () => { throw new Error('session_changed'); };
  service = new SessionDeletionService({
    config,
    stateStore,
    localNodeId: 'node-local',
    lifecycleManager: {
      quarantineSessionFiles: async (sessionId, files) => {
        const result = await original(sessionId, files);
        jobId = result.jobId!;
        return result;
      },
      restore: async (id) => ({ jobId: id, restoredCount: 0, failures: [{ path: 'request.json', error: 'target exists' }] }),
      recordSessionDeletion: lifecycleManager.recordSessionDeletion.bind(lifecycleManager),
    },
  });

  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), (error: unknown) => {
    assert.ok(error instanceof SessionDeletionError);
    assert.equal(error.code, 'session_changed');
    assert.equal(error.jobId, jobId);
    assert.match(error.message, /manual recovery|restore failed|requires recovery/i);
    assert.doesNotMatch(error.message, /files were restored/i);
    return true;
  });
  assert.equal(fs.existsSync(path.join(stateStore.getRunDir('run_restore_partial'), 'request.json')), false);
});

test('session_changed preserves the recovery job when restore throws', async () => {
  createSession();
  addTask('run_restore_throw');
  const original = lifecycleManager.quarantineSessionFiles.bind(lifecycleManager);
  let jobId = '';
  stateStore.deleteSessionOwnedData = () => { throw new Error('session_changed'); };
  service = new SessionDeletionService({
    config,
    stateStore,
    localNodeId: 'node-local',
    lifecycleManager: {
      quarantineSessionFiles: async (sessionId, files) => {
        const result = await original(sessionId, files);
        jobId = result.jobId!;
        return result;
      },
      restore: async () => { throw new Error('restore unavailable'); },
      recordSessionDeletion: lifecycleManager.recordSessionDeletion.bind(lifecycleManager),
    },
  });

  await assert.rejects(service.delete('sess_test', 'all', 'tenant-a'), (error: unknown) => {
    assert.ok(error instanceof SessionDeletionError);
    assert.equal(error.code, 'session_changed');
    assert.equal(error.jobId, jobId);
    assert.match(error.message, /manual recovery|restore failed|requires recovery/i);
    return true;
  });
});
