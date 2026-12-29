import fs from 'node:fs';
import path from 'node:path';
import type { LoadedConfig } from './config.js';
import {
  LifecycleManager,
  type SessionQuarantineFile,
} from './lifecycle-manager.js';
import type { ProjectManager } from './project-manager.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type { StateStore } from './state-store.js';
import { TERMINAL_TASK_STATUSES, type TaskRecord } from './types.js';

export type SessionDeletionMode = 'cleanup' | 'all';

export interface SessionDeletionPreview {
  sessionId: string;
  mode: SessionDeletionMode;
  taskCount: number;
  workflowRunCount?: number;
  fileCount: number;
  totalBytes: number;
  deletable: boolean;
  blockers: Array<{ code: 'active_task' | 'active_workflow' | 'pending_approval' | 'remote_node'; runId?: string }>;
  skippedSharedAssets: Array<{ runId: string; uri: string; artifactId: string }>;
}

export interface SessionDeletionResult {
  deleted: true;
  sessionId: string;
  mode: SessionDeletionMode;
  taskCount: number;
  workflowRunCount?: number;
  quarantineJobId: string | null;
  quarantinedFileCount: number;
  quarantinedBytes: number;
  skippedSharedAssets: SessionDeletionPreview['skippedSharedAssets'];
}

export class SessionDeletionError extends Error {
  constructor(
    public readonly code: 'session_not_found' | 'session_has_blockers' | 'session_changed' | 'quarantine_failed' | 'deletion_failed',
    message: string,
    public readonly jobId?: string,
  ) {
    super(redactSensitiveText(message));
    this.name = 'SessionDeletionError';
  }
}

interface SessionDeletionServiceOptions {
  config: LoadedConfig;
  stateStore: StateStore;
  projectManager?: ProjectManager;
  localNodeId: string;
  lifecycleManager?: Pick<LifecycleManager, 'quarantineSessionFiles' | 'restore' | 'recordSessionDeletion'>;
}

interface EvaluatedSession {
  preview: SessionDeletionPreview;
  tasks: TaskRecord[];
  files: SessionQuarantineFile[];
}

export class SessionDeletionService {
  private readonly config: LoadedConfig;
  private readonly stateStore: StateStore;
  private readonly projectManager?: ProjectManager;
  private readonly localNodeId: string;
  private readonly lifecycleManager: Pick<LifecycleManager, 'quarantineSessionFiles' | 'restore' | 'recordSessionDeletion'>;

  constructor(options: SessionDeletionServiceOptions) {
    this.config = options.config;
    this.stateStore = options.stateStore;
    this.projectManager = options.projectManager;
    this.localNodeId = options.localNodeId;
    this.lifecycleManager = options.lifecycleManager ?? new LifecycleManager({
      config: options.config,
      stateStore: options.stateStore,
      projectManager: options.projectManager,
    });
  }

  public preview(sessionId: string, mode: SessionDeletionMode, tenantId?: string): SessionDeletionPreview | null {
    try {
      return this.evaluate(sessionId, mode, tenantId).preview;
    } catch (error) {
      if (error instanceof SessionDeletionError && error.code === 'session_not_found') return null;
      throw error;
    }
  }

  public async delete(sessionId: string, mode: SessionDeletionMode, tenantId?: string): Promise<SessionDeletionResult> {
    const evaluated = this.evaluate(sessionId, mode, tenantId);
    const { preview, tasks, files } = evaluated;
    if (preview.blockers.length > 0) {
      throw new SessionDeletionError('session_has_blockers', 'Session has active, pending approval, or remote node blockers');
    }

    let quarantined: Awaited<ReturnType<LifecycleManager['quarantineSessionFiles']>>;
    try {
      quarantined = await this.lifecycleManager.quarantineSessionFiles(sessionId, files);
    } catch (error) {
      throw new SessionDeletionError('quarantine_failed', error instanceof Error ? error.message : String(error));
    }
    if (quarantined.failures.length > 0) {
      const restored = quarantined.movedCount > 0 ? await this.restoreAfterFailure(quarantined.jobId) : true;
      throw new SessionDeletionError(
        'quarantine_failed',
        `One or more session files could not be quarantined; ${restored ? 'moved files were restored' : 'quarantined files require manual recovery'}`,
        quarantined.jobId ?? undefined,
      );
    }

    try {
      this.stateStore.deleteSessionOwnedData(
        sessionId,
        mode,
        tenantId,
        tasks.map((task) => task.runId),
      );
    } catch (error) {
      const restored = quarantined.movedCount > 0 ? await this.restoreAfterFailure(quarantined.jobId) : true;
      const recovery = restored ? 'files were restored' : 'quarantined files require manual recovery';
      if (error instanceof Error && error.message === 'session_changed') {
        throw new SessionDeletionError('session_changed', `Session tasks changed during deletion; ${recovery}`, quarantined.jobId ?? undefined);
      }
      throw new SessionDeletionError(
        'deletion_failed',
        `Session database deletion failed; ${recovery}`,
        quarantined.jobId ?? undefined,
      );
    }

    await this.lifecycleManager.recordSessionDeletion({
      sessionId,
      mode,
      taskCount: tasks.length,
      jobId: quarantined.jobId,
      quarantinedFileCount: quarantined.movedCount,
      quarantinedBytes: quarantined.movedBytes,
    });
    return {
      deleted: true,
      sessionId,
      mode,
      taskCount: tasks.length,
      workflowRunCount: preview.workflowRunCount ?? 0,
      quarantineJobId: quarantined.jobId,
      quarantinedFileCount: quarantined.movedCount,
      quarantinedBytes: quarantined.movedBytes,
      skippedSharedAssets: preview.skippedSharedAssets,
    };
  }

  private async restoreAfterFailure(jobId: string | null): Promise<boolean> {
    if (!jobId) return true;
    try {
      const restored = await this.lifecycleManager.restore(jobId);
      return restored.failures.length === 0;
    } catch {
      return false;
    }
  }

  private evaluate(sessionId: string, mode: SessionDeletionMode, tenantId?: string): EvaluatedSession {
    const session = this.stateStore.getSession(sessionId, tenantId);
    if (!session) throw new SessionDeletionError('session_not_found', `Session not found: ${sessionId}`);
    const tasks = this.stateStore.listAllTasksForSession(sessionId, tenantId);
    const blockers: SessionDeletionPreview['blockers'] = [];
    const activeWfRunIds = this.stateStore.listWorkflowRunIdsByStatus(
      { sessionId, ...(tenantId !== undefined ? { tenantId } : {}) },
      ['queued', 'running', 'awaiting_approval'],
    );
    for (const runId of activeWfRunIds) {
      blockers.push({ code: 'active_workflow', runId });
    }
    for (const task of tasks) {
      if (!TERMINAL_TASK_STATUSES.has(task.status)) blockers.push({ code: 'active_task', runId: task.runId });
      if (task.approvalStatus === 'pending_approval') blockers.push({ code: 'pending_approval', runId: task.runId });
    }
    if (session.defaultNodeId && session.defaultNodeId !== this.localNodeId) {
      blockers.push({ code: 'remote_node' });
    }

    const taskRunIds = new Set(tasks.map((task) => task.runId));
    const sharedPaths = new Set<string>();
    const skippedSharedAssets: SessionDeletionPreview['skippedSharedAssets'] = [];
    for (const reference of this.stateStore.listWorkflowArtifactReferences()) {
      const match = /^kdk:\/\/tasks\/([^/]+)\/artifacts\/([^/]+)$/.exec(reference.uri);
      if (!match || !taskRunIds.has(match[1]!)) continue;
      let artifactName: string;
      try {
        artifactName = decodeURIComponent(match[2]!);
      } catch {
        continue;
      }
      if (!artifactName || artifactName === '.' || artifactName === '..' || path.basename(artifactName) !== artifactName) continue;
      sharedPaths.add(path.resolve(this.stateStore.getRunDir(match[1]!), 'artifacts', artifactName));
      skippedSharedAssets.push({ runId: match[1]!, uri: reference.uri, artifactId: reference.artifactId });
    }

    const files = new Map<string, SessionQuarantineFile>();
    for (const task of tasks) {
      const runDir = this.stateStore.getRunDir(task.runId);
      for (const file of this.collectRunFiles(runDir, task.runId)) files.set(file.relativePath, file);
      let mirrors: string[] = [];
      try {
        mirrors = this.stateStore.getExportedOutputFiles(task);
      } catch {
        mirrors = [];
      }
      for (const mirror of mirrors) {
        const candidate = this.makeCandidate(mirror, 'outputs', task.runId, 'output_mirror');
        if (candidate) files.set(candidate.relativePath, candidate);
      }
      const candidate = this.makeCandidate(
        this.stateStore.getConversationLogPath(task.runId, task.createdAt),
        'conversations',
        task.runId,
        'conversation',
      );
      if (candidate) files.set(candidate.relativePath, candidate);
    }
    const selected = [...files.values()]
      .filter((file) => !sharedPaths.has(path.resolve(this.config.paths.userDataDir, file.relativePath)))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return {
      preview: {
        sessionId,
        mode,
        taskCount: tasks.length,
        workflowRunCount: this.stateStore.countWorkflowRuns({ sessionId }),
        fileCount: selected.length,
        totalBytes: selected.reduce((sum, file) => sum + file.sizeBytes, 0),
        deletable: blockers.length === 0,
        blockers,
        skippedSharedAssets,
      },
      tasks,
      files: selected,
    };
  }

  private collectRunFiles(runDir: string, runId: string): SessionQuarantineFile[] {
    const rootStat = this.lstatOrNull(runDir);
    if (!rootStat) return [];
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      const candidate = this.makeCandidate(runDir, 'runs', runId, 'artifact');
      return candidate ? [candidate] : [];
    }
    const files: SessionQuarantineFile[] = [];
    const visit = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          visit(target);
          continue;
        }
        const relative = path.relative(runDir, target);
        const kind: SessionQuarantineFile['kind'] = relative === 'request.json'
          ? 'request_file'
          : relative === 'result.json'
            ? 'result_file'
            : relative === 'events.jsonl' || relative.startsWith('events.jsonl.')
              ? 'event_log'
              : entry.name === 'worker.log' || /^worker\.log\.\d+$/.test(entry.name)
                ? 'worker_log'
                : 'artifact';
        const candidate = this.makeCandidate(target, 'runs', runId, kind);
        if (candidate) files.push(candidate);
      }
    };
    visit(runDir);
    return files;
  }

  private makeCandidate(
    target: string,
    rootKind: SessionQuarantineFile['rootKind'],
    runId: string,
    kind: SessionQuarantineFile['kind'],
  ): SessionQuarantineFile | null {
    const stat = this.lstatOrNull(target);
    if (!stat) return null;
    return {
      rootKind,
      relativePath: path.relative(this.config.paths.userDataDir, path.resolve(target)),
      runId,
      kind,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  private lstatOrNull(target: string): fs.Stats | null {
    try {
      return fs.lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw error;
    }
  }
}
