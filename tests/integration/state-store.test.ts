import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
    assert.equal(events.length, 5);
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
});
