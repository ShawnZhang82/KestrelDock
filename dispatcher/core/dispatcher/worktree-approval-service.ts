import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DispatchRuntimeOptions, TaskSummaryView } from '../dispatcher.js';
import type { StateStore } from '../state-store.js';
import {
  captureBeforeFileMutation,
  discardUncommittedJournal,
  executeRunRollback,
  previewRunRollback,
  readRunJournalChangedFiles,
  recordAfterFileMutation,
  type RunRollbackPreview,
  type RunRollbackResult,
} from '../run-file-journal.js';
import { PolicyViolationError } from '../policy.js';
import type { ApprovalStatus, PlatformProvider, TaskRecord, TaskStatus } from '../types.js';

const execFileAsync = promisify(execFile);

export interface PatchPreview {
  run_id: string;
  role: string;
  status: TaskStatus;
  approval_status: ApprovalStatus | null;
  approval_note: string | null;
  approved_at: string | null;
  review_run_id: string | null;
  source_workspace: string;
  worktree_path: string | null;
  changed_files: string[];
  patch_diff: string;
}


export interface WorktreeApprovalServiceDeps {
  stateStore: StateStore;
  platform: PlatformProvider;
  dispatchTask: (
    rawRequest: unknown,
    runtimeOptions?: DispatchRuntimeOptions,
  ) => Promise<TaskSummaryView>;
  formatTaskView: (task: TaskRecord) => TaskSummaryView;
}

export class WorktreeApprovalService {
  private readonly stateStore: StateStore;
  private readonly platform: PlatformProvider;
  private readonly dispatchTaskFn: WorktreeApprovalServiceDeps['dispatchTask'];
  private readonly formatTaskViewFn: WorktreeApprovalServiceDeps['formatTaskView'];

  constructor(deps: WorktreeApprovalServiceDeps) {
    this.stateStore = deps.stateStore;
    this.platform = deps.platform;
    this.dispatchTaskFn = deps.dispatchTask;
    this.formatTaskViewFn = deps.formatTaskView;
  }

  public async getPatchPreview(runId: string): Promise<PatchPreview> {
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new Error(`Unknown run_id: ${runId}`);
    }
    const artifactsDir = this.stateStore.getArtifactsDir(runId);
    const patchPath = path.join(artifactsDir, 'patch.diff');
    const changesDiffPath = path.join(artifactsDir, 'changes.diff');
    const changedPath = path.join(artifactsDir, 'changed-files.json');

    const patchDiff = fs.existsSync(patchPath)
      ? fs.readFileSync(patchPath, 'utf8')
      : fs.existsSync(changesDiffPath)
        ? fs.readFileSync(changesDiffPath, 'utf8')
        : '';
    let changedFiles: string[] = [];
    if (fs.existsSync(changedPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(changedPath, 'utf8')) as {
          changed_files?: string[];
        };
        if (Array.isArray(parsed.changed_files)) {
          changedFiles = parsed.changed_files;
        }
      } catch {
        // ignore malformed metadata
      }
    }
    if (changedFiles.length === 0) {
      changedFiles = readRunJournalChangedFiles(this.stateStore.getRunDir(runId));
    }

    return {
      run_id: task.runId,
      role: task.role,
      status: task.status,
      approval_status: task.approvalStatus,
      approval_note: task.approvalNote,
      approved_at: task.approvedAt,
      review_run_id: task.reviewRunId,
      source_workspace: task.sourceWorkspace,
      worktree_path: task.worktreePath,
      changed_files: changedFiles,
      patch_diff: patchDiff,
    };
  }

  /**
   * Dispatches a read-only Reviewer cross-check against a Writer task's isolated worktree
   * before human approval.
   */
  public async requestReviewForWriter(runId: string): Promise<TaskSummaryView> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (!task.worktreePath || !fs.existsSync(task.worktreePath)) {
      throw new Error(
        `Isolated worktree for ${runId} is no longer available on disk for cross-review`,
      );
    }
    const preview = await this.getPatchPreview(runId);
    const reviewView = await this.dispatchTaskFn({
      role: 'reviewer',
      task: `Cross-review Writer run ${runId} changes before human approval: ${task.task}`,
      inputs: {
        workspace: task.worktreePath,
        paths: preview.changed_files.length > 0 ? preview.changed_files : undefined,
      },
      wait_seconds: 0,
    });
    this.stateStore.setReviewRunId(runId, reviewView.run_id);
    this.stateStore.appendEvent(runId, 'cross_review_requested', {
      reviewRunId: reviewView.run_id,
    });
    return reviewView;
  }

  /**
   * Human-confirmed merge: dry-run validates `git apply --check`, applies `patch.diff` to
   * sourceWorkspace, updates approval status to `approved`, and cleans up the isolated worktree.
   */
  public async approveAndMerge(
    runId: string,
    options: { note?: string } = {},
  ): Promise<{ task: TaskSummaryView; applied: boolean; changed_files: string[] }> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (task.status !== 'succeeded') {
      throw new Error(
        `Cannot approve task ${runId} in status '${task.status}' (must be 'succeeded')`,
      );
    }
    if (task.approvalStatus !== 'pending_approval') {
      throw new Error(
        `Task ${runId} is not pending approval (current approval_status=${task.approvalStatus ?? 'none'})`,
      );
    }
    if (task.worktreePath && !fs.existsSync(task.worktreePath)) {
      throw new Error(
        `worktree_missing: isolated worktree for task ${runId} has already been cleaned up; refusing to apply stale patch.diff to source workspace — reject this stale approval instead`,
      );
    }

    const preview = await this.getPatchPreview(runId);
    const patchPath = path.join(this.stateStore.getArtifactsDir(runId), 'patch.diff');
    let applied = false;

    if (preview.patch_diff.trim().length > 0 && fs.existsSync(patchPath)) {
      try {
        await execFileAsync('git', ['apply', '--check', patchPath], {
          cwd: task.sourceWorkspace,
          timeout: 15000,
        });
      } catch (err) {
        const e = err as { stderr?: string; message?: string };
        throw new Error(
          `merge_conflict: patch.diff cannot apply cleanly to ${task.sourceWorkspace}: ${(e.stderr ?? e.message ?? '').trim()}`,
        );
      }

      const runDir = this.stateStore.getRunDir(runId);
      for (const relPath of preview.changed_files) {
        try {
          captureBeforeFileMutation({ runDir, workspaceRoot: task.sourceWorkspace, relativePath: relPath });
        } catch { /* best-effort pre-merge journal */ }
      }
      try {
        await execFileAsync('git', ['apply', patchPath], {
          cwd: task.sourceWorkspace,
          timeout: 15000,
        });
      } catch (applyErr) {
        discardUncommittedJournal(runDir);
        throw applyErr;
      }
      applied = true;
      for (const relPath of preview.changed_files) {
        try {
          recordAfterFileMutation({ runDir, workspaceRoot: task.sourceWorkspace, relativePath: relPath });
        } catch { /* best-effort post-merge journal */ }
      }
    }

    if (task.worktreePath) {
      await this.platform.workspace.cleanupStaleWorktree(
        task.worktreePath,
        task.sourceWorkspace,
      );
      this.stateStore.updateWorktreePath(runId, null);
    }

    if (task.resultJson) {
      try {
        const parsed = JSON.parse(task.resultJson) as Record<string, unknown>;
        parsed['approval_status'] = 'approved';
        this.stateStore.transitionStatus(runId, 'succeeded', { result: parsed });
      } catch {
        // non-fatal
      }
    }

    const updated = this.stateStore.updateApproval(runId, 'approved', options.note ?? null);
    this.stateStore.appendEvent(runId, 'patch_approved_merged', {
      applied,
      changedFiles: preview.changed_files,
      note: options.note ?? null,
    });

    if (!updated) throw new Error(`Task ${runId} disappeared after approval`);
    return {
      task: this.formatTaskViewFn(updated),
      applied,
      changed_files: preview.changed_files,
    };
  }

  /**
   * Human rejection: discards isolated worktree without touching sourceWorkspace.
   */
  public async rejectPatch(
    runId: string,
    options: { note?: string } = {},
  ): Promise<TaskSummaryView> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (task.approvalStatus !== 'pending_approval') {
      throw new Error(
        `Task ${runId} is not pending approval (current approval_status=${task.approvalStatus ?? 'none'})`,
      );
    }

    if (task.worktreePath) {
      await this.platform.workspace.cleanupStaleWorktree(
        task.worktreePath,
        task.sourceWorkspace,
      );
      this.stateStore.updateWorktreePath(runId, null);
    }

    if (task.resultJson) {
      try {
        const parsed = JSON.parse(task.resultJson) as Record<string, unknown>;
        parsed['approval_status'] = 'rejected';
        this.stateStore.transitionStatus(runId, 'succeeded', { result: parsed });
      } catch {
        // non-fatal
      }
    }

    const updated = this.stateStore.updateApproval(runId, 'rejected', options.note ?? null);
    this.stateStore.appendEvent(runId, 'patch_rejected', {
      note: options.note ?? null,
    });

    if (!updated) throw new Error(`Task ${runId} disappeared after rejection`);
    return this.formatTaskViewFn(updated);
  }

  /** P58.2b: Preview pre-run file rollback & conflict status for any journaled task. */
  public previewTaskRollback(runId: string): RunRollbackPreview {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    return previewRunRollback(this.stateStore.getRunDir(runId));
  }

  /** P58.2b: Execute conflict-checked one-click rollback of a task's workspace mutations. */
  public rollbackTaskChanges(runId: string, options: { force?: boolean } = {}): RunRollbackResult {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (
      task.status === 'queued' ||
      task.status === 'preparing' ||
      task.status === 'running' ||
      task.status === 'validating' ||
      task.status === 'retry_wait'
    ) {
      throw new PolicyViolationError(
        'task_still_active',
        `Cannot roll back task ${runId} while it is still '${task.status}'. Wait for completion or cancel the task first.`,
      );
    }
    const result = executeRunRollback(this.stateStore.getRunDir(runId), options);
    this.stateStore.appendEvent(runId, 'task_rolled_back', {
      restored: result.restored,
      deleted: result.deleted,
      skipped: result.skipped,
      force: Boolean(options.force),
    });
    return result;
  }
}
