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
  fileCount: number;
  totalBytes: number;
  deletable: boolean;
  blockers: Array<{ code: 'active_task' | 'pending_approval' | 'remote_node'; runId?: string }>;
  skippedSharedAssets: Array<{ runId: string; uri: string; artifactId: string }>;
}

export interface SessionDeletionResult {
  deleted: true;
  sessionId: string;
  mode: SessionDeletionMode;
  taskCount: number;
  quarantineJobId: string | null;
  quarantinedFileCount: number;
  quarantinedBytes: number;
  skippedSharedAssets: SessionDeletionPreview['skippedSharedAssets'];
}

export class SessionDeletionError extends Error {
  constructor(
    public readonly code: 'session_not_found' | 'session_has_blockers' | 'session_changed' | 'quarantine_failed',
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
      if (quarantined.jobId && quarantined.movedCount > 0) {
        await this.lifecycleManager.restore(quarantined.jobId);
      }
      throw new SessionDeletionError('quarantine_failed', 'One or more session files could not be quarantined', quarantined.jobId ?? undefined);
    }

    try {
      this.stateStore.deleteSessionOwnedData(
        sessionId,
        mode,
        tenantId,
        tasks.map((task) => task.runId),
      );
    } catch (error) {
      if (quarantined.jobId && quarantined.movedCount > 0) {
        await this.lifecycleManager.restore(quarantined.jobId);
      }
      if (error instanceof Error && error.message === 'session_changed') {
        throw new SessionDeletionError('session_changed', 'Session tasks changed during deletion; files were restored', quarantined.jobId ?? undefined);
      }
      throw error;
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
      quarantineJobId: quarantined.jobId,
      quarantinedFileCount: quarantined.movedCount,
      quarantinedBytes: quarantined.movedBytes,
      skippedSharedAssets: preview.skippedSharedAssets,
    };
  }

  private evaluate(sessionId: string, mode: SessionDeletionMode, tenantId?: string): EvaluatedSession {
    const session = this.stateStore.getSession(sessionId, tenantId);
    if (!session) throw new SessionDeletionError('session_not_found', `Session not found: ${sessionId}`);
    const tasks = this.stateStore.listAllTasksForSession(sessionId, tenantId);
    const blockers: SessionDeletionPreview['blockers'] = [];
    for (const task of tasks) {
      if (!TERMINAL_TASK_STATUSES.has(task.status)) blockers.push({ code: 'active_task', runId: task.runId });
      if (task.approvalStatus === 'pending_approval') blockers.push({ code: 'pending_approval', runId: task.runId });
    }
    if (session.defaultNodeId && session.defaultNodeId !== this.localNodeId) {
      blockers.push({ code: 'remote_node' });
    }

    const referencesByUri = new Map<string, Array<{ artifactId: string; runId: string; uri: string; tenantId: string }>>();
    for (const reference of this.stateStore.listWorkflowArtifactReferences()) {
      const existing = referencesByUri.get(reference.uri) ?? [];
      existing.push(reference);
      referencesByUri.set(reference.uri, existing);
    }
    const sharedPaths = new Set<string>();
    const skippedSharedAssets: SessionDeletionPreview['skippedSharedAssets'] = [];
    for (const task of tasks) {
      if (!task.artifactsJson) continue;
      try {
        const artifacts = JSON.parse(task.artifactsJson) as Array<{ name?: unknown; relativePath?: unknown }>;
        if (!Array.isArray(artifacts)) continue;
        for (const artifact of artifacts) {
          if (typeof artifact.name !== 'string' || typeof artifact.relativePath !== 'string') continue;
          const uri = `kdk://tasks/${task.runId}/artifacts/${artifact.name}`;
          for (const reference of referencesByUri.get(uri) ?? []) {
            sharedPaths.add(path.resolve(this.stateStore.getRunDir(task.runId), artifact.relativePath));
            skippedSharedAssets.push({ runId: task.runId, uri, artifactId: reference.artifactId });
          }
        }
      } catch {
        continue;
      }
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
