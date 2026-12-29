import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorktreeApprovalService } from '../../dispatcher/core/dispatcher/worktree-approval-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import type { TaskSummaryView } from '../../dispatcher/core/dispatcher.js';

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-wt-guard-'));
  const sourceRepo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(sourceRepo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', sourceRepo]);
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: sourceRepo });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: sourceRepo });
  const filePath = path.join(sourceRepo, 'src', 'hello.ts');
  const original = 'export const msg = "Hi ${name}";\n';
  const modified = 'export const msg = "Hello ${name}";\n';
  fs.writeFileSync(filePath, original, 'utf8');
  execFileSync('git', ['add', 'src/hello.ts'], { cwd: sourceRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: sourceRepo });

  fs.writeFileSync(filePath, modified, 'utf8');
  const patch = execFileSync('git', ['diff'], { cwd: sourceRepo, encoding: 'utf8' });
  execFileSync('git', ['checkout', '--', 'src/hello.ts'], { cwd: sourceRepo });

  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const svc = new WorktreeApprovalService({
    stateStore: store,
    platform: createGenericPlatformProvider(),
    dispatchTask: async () => ({} as TaskSummaryView),
    formatTaskView: (t) => ({ run_id: t.runId, status: t.status, approval_status: t.approvalStatus } as unknown as TaskSummaryView),
  });
  return { tmp, sourceRepo, filePath, original, patch, store, svc };
}

test('BUG-073: approveAndMerge refuses to apply patch.diff when isolated worktree is already deleted, while rejectPatch safely clears it', async () => {
  const f = makeFixture();
  try {
    const missingWt = path.join(f.tmp, 'workspaces', 'wt-missing');
    f.store.createTask({
      runId: 'run_stale_wt',
      batchId: null,
      role: 'coding/writer',
      task: 'old writer task',
      requestJson: '{}',
      affinityKey: 'k',
      priority: 50,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: f.sourceRepo,
    });
    f.store.transitionStatus('run_stale_wt', 'succeeded');
    f.store.updateApproval('run_stale_wt', 'pending_approval');
    f.store.updateWorktreePath('run_stale_wt', missingWt);
    const artDir = f.store.getArtifactsDir('run_stale_wt');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'patch.diff'), f.patch, 'utf8');

    await assert.rejects(
      () => f.svc.approveAndMerge('run_stale_wt', { note: 'should be blocked' }),
      /worktree_missing/,
    );
    assert.equal(fs.readFileSync(f.filePath, 'utf8'), f.original, 'source file must NOT be modified by stale patch');
    assert.equal(f.store.getTask('run_stale_wt')?.approvalStatus, 'pending_approval');

    const rejected = await f.svc.rejectPatch('run_stale_wt', { note: '过期清理：隔离工作树已不存在' });
    assert.equal(rejected.approval_status, 'rejected');
    assert.equal(f.store.getTask('run_stale_wt')?.worktreePath, null);
    assert.equal(fs.readFileSync(f.filePath, 'utf8'), f.original, 'rejectPatch must never touch source workspace');
  } finally {
    f.store.close();
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});

test('BUG-073: approveAndMerge still merges normally when the worktree directory exists on disk', async () => {
  const f = makeFixture();
  try {
    const wtDir = path.join(f.tmp, 'workspaces', 'wt-present');
    fs.mkdirSync(wtDir, { recursive: true });
    f.store.createTask({
      runId: 'run_live_wt',
      batchId: null,
      role: 'coding/writer',
      task: 'valid writer task',
      requestJson: '{}',
      affinityKey: 'k',
      priority: 50,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: f.sourceRepo,
    });
    f.store.transitionStatus('run_live_wt', 'succeeded');
    f.store.updateApproval('run_live_wt', 'pending_approval');
    f.store.updateWorktreePath('run_live_wt', wtDir);
    const artDir = f.store.getArtifactsDir('run_live_wt');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'patch.diff'), f.patch, 'utf8');

    const res = await f.svc.approveAndMerge('run_live_wt', { note: 'ok' });
    assert.equal(res.applied, true);
    assert.equal(fs.readFileSync(f.filePath, 'utf8'), 'export const msg = "Hello ${name}";\n');
    assert.equal(f.store.getTask('run_live_wt')?.approvalStatus, 'approved');
  } finally {
    f.store.close();
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
});
