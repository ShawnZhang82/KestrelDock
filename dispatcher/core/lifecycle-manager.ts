import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { LoadedConfig, LifecycleConfig } from './config.js';
import type { ProjectManager } from './project-manager.js';
import type { StateStore } from './state-store.js';
import type { TaskRecord } from './types.js';
import { applyLifecyclePolicy, readLifecyclePolicySync } from './lifecycle-policy.js';

type RootKind = 'runs' | 'outputs' | 'conversations';
export type ManagedFileKind =
  | 'worker_log' | 'event_log' | 'output_mirror' | 'conversation'
  | 'request_file' | 'result_file' | 'artifact';

export interface SessionQuarantineFile {
  rootKind: RootKind;
  relativePath: string;
  runId: string;
  kind: ManagedFileKind;
  sizeBytes: number;
  mtimeMs: number;
}

export type DiskPressureLevel = 'normal' | 'warning' | 'cleanup' | 'emergency';

export interface FilesystemCapacitySample {
  totalBytes: number;
  capacityUsedBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedPercent: number;
  level: DiskPressureLevel;
  sampledAt: string;
}

export function classifyDiskPressure(
  usedPercent: number,
  thresholds: LifecycleConfig['disk'],
): DiskPressureLevel {
  if (usedPercent >= thresholds.emergency_percent) return 'emergency';
  if (usedPercent >= thresholds.cleanup_percent) return 'cleanup';
  if (usedPercent >= thresholds.warning_percent) return 'warning';
  return 'normal';
}

export interface LifecycleCandidate {
  rootKind: RootKind;
  relativePath: string;
  path: string;
  runId: string;
  kind: ManagedFileKind;
  sizeBytes: number;
  mtimeMs: number;
  retentionDays: number;
}

export interface LifecycleLogInventoryClass {
  fileCount: number;
  totalBytes: number;
  retentionDays: number;
  maxFileBytes: number;
  rotateCount: number;
  maxBytesPerRun: number;
  compression: 'none' | 'gzip';
}

export interface LifecyclePlan {
  generatedAt: string;
  mode: 'dry_run';
  candidateCount: number;
  candidateBytes: number;
  protectedCount: number;
  skippedCount: number;
  candidates: LifecycleCandidate[];
  inventory: {
    workerLogs: LifecycleLogInventoryClass;
    eventLogs: LifecycleLogInventoryClass;
    auditRecords: {
      canonicalStore: 'SQLite task_events';
      lifecycleAudit: 'lifecycle-audit.jsonl';
      cleanupEligible: false;
      note: string;
    };
  };
  warnings: string[];
}

export interface PurgeCandidate {
  jobId: string;
  runId: string;
  kind: ManagedFileKind;
  relativePath: string;
  quarantineRelativePath: string;
  sizeBytes: number;
  quarantineUntil: string;
  pendingCompletion: boolean;
}

export interface PurgePlan {
  generatedAt: string;
  eligibleJobCount: number;
  candidateCount: number;
  candidateBytes: number;
  waitingJobCount: number;
  skippedCount: number;
  candidates: PurgeCandidate[];
  warnings: string[];
}


interface ManagedRoot {
  kind: RootKind;
  configuredPath: string;
  realPath: string;
}

interface QuarantineEntry {
  sourceRelativePath: string;
  quarantineRelativePath: string;
  rootKind: RootKind;
  runId: string;
  kind: ManagedFileKind;
  sizeBytes: number;
  mtimeMs: number;
  status: 'pending' | 'quarantined' | 'restored' | 'failed' | 'purge_pending' | 'purged';
  sha256?: string;
  error?: string;
}

interface QuarantineManifest {
  version: 1;
  jobId: string;
  createdAt: string;
  quarantineUntil: string;
  status: 'quarantined' | 'partially_quarantined' | 'restored' | 'partially_purged' | 'purged';
  entries: QuarantineEntry[];
}

export interface LifecycleManagerOptions {
  config: Pick<LoadedConfig, 'paths' | 'lifecycle'>;
  stateStore: Pick<StateStore, 'getTask'>;
  projectManager?: Pick<ProjectManager, 'listProjects' | 'isLocalProject'>;
  now?: () => number;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function parseJson<T>(raw: string, description: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error('Invalid ' + description + ' JSON');
  }
}

function daysToMs(days: number): number {
  return days * 24 * 60 * 60 * 1000;
}

export class LifecycleManager {
  private readonly userDataDir: string;
  private readonly runsDir: string;
  private readonly outputsDir: string;
  private readonly conversationsDir: string;
  private readonly config: LifecycleConfig;
  private readonly stateStore: Pick<StateStore, 'getTask'>;
  private readonly projectManager?: Pick<ProjectManager, 'listProjects' | 'isLocalProject'>;
  private readonly now: () => number;
  private readonly pinsPath: string;
  private readonly quarantineDir: string;

  constructor(options: LifecycleManagerOptions) {
    this.userDataDir = path.resolve(options.config.paths.userDataDir);
    this.runsDir = path.resolve(options.config.paths.runsDir);
    this.outputsDir = path.resolve(options.config.paths.outputsDir);
    this.conversationsDir = path.resolve(options.config.paths.conversationsDir);
    this.config = applyLifecyclePolicy(
      options.config.lifecycle,
      readLifecyclePolicySync(this.userDataDir)?.policy ?? null,
    );
    this.stateStore = options.stateStore;
    this.projectManager = options.projectManager;
    this.now = options.now ?? Date.now;
    this.pinsPath = path.join(this.userDataDir, 'lifecycle-pins.json');
    this.quarantineDir = path.join(this.userDataDir, 'quarantine');
  }

  private async assertUserDataDir(): Promise<string> {
    const stat = await fs.lstat(this.userDataDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('User data directory must be a real directory: ' + this.userDataDir);
    }
    return fs.realpath(this.userDataDir);
  }

  /**
   * Lightweight filesystem-only probe for scheduling and federation metadata.
   * Unlike status(), this does not walk managed roots or enumerate task assets.
   */
  public async readFilesystemCapacity(): Promise<FilesystemCapacitySample | null> {
    try {
      const safeDataDir = await this.assertUserDataDir();
      const stats = await fs.statfs(safeDataDir);
      const totalBlocks = Number(stats.blocks);
      const freeBlocks = Number(stats.bfree);
      const availableBlocks = Number(stats.bavail);
      const blockSize = Number(stats.bsize);
      if (!Number.isFinite(totalBlocks) || !Number.isFinite(freeBlocks)
        || !Number.isFinite(availableBlocks) || !Number.isFinite(blockSize)
        || totalBlocks <= 0 || blockSize <= 0
        || freeBlocks < 0 || freeBlocks > totalBlocks
        || availableBlocks < 0 || availableBlocks > totalBlocks) {
        return null;
      }

      const totalBytes = Math.round(totalBlocks * blockSize);
      const freeBytes = Math.round(freeBlocks * blockSize);
      const availableBytes = Math.round(availableBlocks * blockSize);
      if (![totalBytes, freeBytes, availableBytes].every(Number.isFinite)) return null;
      const capacityUsedBytes = Math.max(0, totalBytes - availableBytes);
      const usedPercent = Math.round((capacityUsedBytes / totalBytes) * 1000) / 10;
      return {
        totalBytes,
        capacityUsedBytes,
        freeBytes,
        availableBytes,
        usedPercent,
        level: classifyDiskPressure(usedPercent, this.config.disk),
        sampledAt: new Date(this.now()).toISOString(),
      };
    } catch {
      return null;
    }
  }

  private async hashFile(filePath: string): Promise<string> {
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(filePath);
      stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
      stream.once('error', reject);
      stream.once('end', resolve);
    });
    return hash.digest('hex');
  }

  private async appendAudit(event: Record<string, unknown>): Promise<void> {
    await this.assertUserDataDir();
    const auditPath = path.join(this.userDataDir, 'lifecycle-audit.jsonl');
    const existing = await fs.lstat(auditPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error('Lifecycle audit path must be a regular file');
    }
    const record = {
      timestamp: new Date(this.now()).toISOString(),
      nodeLocal: true,
      ...event,
    };
    await fs.appendFile(auditPath, JSON.stringify(record) + String.fromCharCode(10), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'a',
    });
  }

  private async safeQuarantinePayloadPath(
    jobDir: string,
    relativePath: string,
    allowMissingFinal = false,
  ): Promise<string> {
    if (
      path.isAbsolute(relativePath) ||
      relativePath.split(/[\\/]+/).includes('..') ||
      relativePath.split(/[\\/]+/).includes('')
    ) {
      throw new Error('Unsafe quarantine payload path');
    }
    const payloadDir = path.join(jobDir, 'payload');
    const payloadDirStat = await fs.lstat(payloadDir);
    if (payloadDirStat.isSymbolicLink() || !payloadDirStat.isDirectory()) {
      throw new Error('Invalid quarantine payload directory');
    }
    const jobReal = await fs.realpath(jobDir);
    const payloadReal = await fs.realpath(payloadDir);
    if (!isWithin(jobReal, payloadReal) || payloadReal === jobReal) {
      throw new Error('Quarantine payload escapes job directory');
    }
    const target = path.resolve(jobDir, relativePath);
    if (!isWithin(payloadDir, target) || target === payloadDir) {
      throw new Error('Quarantine payload escapes payload directory');
    }
    const targetStat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (allowMissingFinal && error.code === 'ENOENT') return null;
      throw error;
    });
    if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
      throw new Error('Quarantine payload must be a regular file');
    }
    const parentReal = await fs.realpath(path.dirname(target));
    if (!isWithin(payloadReal, parentReal)) {
      throw new Error('Quarantine payload parent escapes payload directory');
    }
    return target;
  }

  private async ensureQuarantineDir(): Promise<void> {
    const dataReal = await this.assertUserDataDir();
    let stat = await fs.lstat(this.quarantineDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) {
      await fs.mkdir(this.quarantineDir, { recursive: false });
      stat = await fs.lstat(this.quarantineDir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Quarantine path must be a real directory');
    }
    const quarantineReal = await fs.realpath(this.quarantineDir);
    if (!isWithin(dataReal, quarantineReal) || quarantineReal === dataReal) {
      throw new Error('Quarantine path escapes user data directory');
    }
  }

  private async getManagedRoots(warnings: string[]): Promise<ManagedRoot[]> {
    const dataReal = await this.assertUserDataDir();
    const configured: Array<[RootKind, string]> = [
      ['runs', this.runsDir],
      ['outputs', this.outputsDir],
      ['conversations', this.conversationsDir],
    ];
    const roots: ManagedRoot[] = [];

    for (const [kind, configuredPath] of configured) {
      if (!isWithin(this.userDataDir, configuredPath) || configuredPath === this.userDataDir) {
        warnings.push('Skipped ' + kind + ': configured path is outside user_data_dir');
        continue;
      }
      try {
        const stat = await fs.lstat(configuredPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          warnings.push('Skipped ' + kind + ': configured root is not a real directory');
          continue;
        }
        const realPath = await fs.realpath(configuredPath);
        if (realPath === dataReal || !isWithin(dataReal, realPath)) {
          warnings.push('Skipped ' + kind + ': configured root escapes user_data_dir');
          continue;
        }
        if (roots.some((root) => root.realPath === realPath)) {
          warnings.push('Skipped ' + kind + ': managed roots must be distinct directories');
          continue;
        }
        roots.push({ kind, configuredPath, realPath });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          warnings.push('Skipped ' + kind + ': ' + String(error));
        }
      }
    }

    return roots;
  }

  private async readPinnedRuns(): Promise<Set<string>> {
    await this.assertUserDataDir();
    try {
      const stat = await fs.lstat(this.pinsPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('Pinned-run registry must be a regular file');
      }
      const parsed = parseJson<{ version?: number; runIds?: string[] }>(
        await fs.readFile(this.pinsPath, 'utf8'),
        'lifecycle-pins',
      );
      if (!Array.isArray(parsed.runIds)) return new Set();
      return new Set(parsed.runIds.filter((id) => typeof id === 'string'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
      throw error;
    }
  }

  private async writePinnedRuns(runIds: Set<string>): Promise<void> {
    await this.assertUserDataDir();
    const tempPath = this.pinsPath + '.tmp-' + randomUUID();
    const payload = JSON.stringify({
      version: 1,
      runIds: Array.from(runIds).sort(),
      updatedAt: new Date(this.now()).toISOString(),
    }, null, 2);
    await fs.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, this.pinsPath);
  }

  async pin(runId: string): Promise<{ runId: string; pinned: true }> {
    if (!/^run_[A-Za-z0-9_-]+$/.test(runId)) throw new Error('Invalid run ID');
    const pins = await this.readPinnedRuns();
    pins.add(runId);
    await this.writePinnedRuns(pins);
    return { runId, pinned: true };
  }

  async unpin(runId: string): Promise<{ runId: string; pinned: false }> {
    if (!/^run_[A-Za-z0-9_-]+$/.test(runId)) throw new Error('Invalid run ID');
    const pins = await this.readPinnedRuns();
    pins.delete(runId);
    await this.writePinnedRuns(pins);
    return { runId, pinned: false };
  }

  private isProtectedByProject(task: TaskRecord): boolean {
    if (!this.config.protection.active_projects || !this.projectManager) return false;
    const workspace = path.resolve(task.sourceWorkspace);
    return this.projectManager.listProjects({ includeArchived: false }).some((project) => {
      if (!this.projectManager!.isLocalProject(project)) return false;
      const projectRoot = path.resolve(project.root_path);
      return isWithin(projectRoot, workspace);
    });
  }

  private isTaskProtected(task: TaskRecord, pins: Set<string>): boolean {
    if (this.config.protection.pinned_artifacts && pins.has(task.runId)) return true;

    if (
      this.config.protection.running &&
      ['queued', 'preparing', 'running', 'validating', 'retry_wait'].includes(task.status)
    ) return true;

    if (
      this.config.protection.pending_approval &&
      task.approvalStatus === 'pending_approval'
    ) return true;

    if (task.status === 'failed' && this.config.protection.failed_tasks_days > 0) {
      const failedAt = task.finishedAt ?? task.updatedAt;
      const failedTime = Date.parse(failedAt);
      if (!Number.isFinite(failedTime) || this.now() - failedTime < daysToMs(this.config.protection.failed_tasks_days)) {
        return true;
      }
    }

    if (this.isProtectedByProject(task)) return true;
    return false;
  }

  private candidateKind(rootKind: RootKind, relativeToRoot: string, filename: string):
    { kind: ManagedFileKind; retentionDays: number } | null {
    if (rootKind === 'runs') {
      if (path.dirname(relativeToRoot) !== '.') return null;
      if (/^worker\.log(?:\.\d+)?$/.test(filename)) {
        return { kind: 'worker_log', retentionDays: this.config.worker_logs.retention_days };
      }
      if (filename === 'events.jsonl' ||
        /^events\.jsonl\.\d{8}T\d{9}Z-[a-f0-9-]{36}(?:\.gz)?$/.test(filename)) {
        return { kind: 'event_log', retentionDays: this.config.events.retention_days };
      }
      return null;
    }
    if (rootKind === 'outputs') {
      return { kind: 'output_mirror', retentionDays: this.config.outputs.retention_days };
    }
    if (rootKind === 'conversations' && filename.endsWith('.md')) {
      return { kind: 'conversation', retentionDays: this.config.conversations.retention_days };
    }
    return null;
  }

  private async collectFiles(
    base: string,
    root: ManagedRoot,
    out: Array<{ absolutePath: string; relativeToRoot: string; sizeBytes: number; mtimeMs: number }>,
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(base, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      const absolutePath = path.join(base, entry.name);
      const stat = await fs.lstat(absolutePath).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await this.collectFiles(absolutePath, root, out);
      } else if (stat.isFile()) {
        const realPath = await fs.realpath(absolutePath).catch(() => '');
        if (!realPath || !isWithin(root.realPath, realPath)) continue;
        out.push({
          absolutePath,
          relativeToRoot: path.relative(root.configuredPath, absolutePath),
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }

  async plan(): Promise<LifecyclePlan> {
    const warnings: string[] = [];
    const roots = await this.getManagedRoots(warnings);
    const pins = await this.readPinnedRuns();
    const runTasks = new Map<string, TaskRecord>();
    const runFolderIds: string[] = [];
    const candidates: LifecycleCandidate[] = [];
    const inventory: LifecyclePlan['inventory'] = {
      workerLogs: {
        fileCount: 0,
        totalBytes: 0,
        retentionDays: this.config.worker_logs.retention_days,
        maxFileBytes: Math.round(this.config.worker_logs.max_file_mb * 1024 * 1024),
        rotateCount: this.config.worker_logs.rotate_count,
        maxBytesPerRun: Math.round(this.config.worker_logs.max_file_mb * 1024 * 1024)
          * (this.config.worker_logs.rotate_count + 1),
        compression: 'none',
      },
      eventLogs: {
        fileCount: 0,
        totalBytes: 0,
        retentionDays: this.config.events.retention_days,
        maxFileBytes: Math.round(this.config.events.max_file_mb * 1024 * 1024),
        rotateCount: this.config.events.rotate_count,
        maxBytesPerRun: Math.round(this.config.events.max_file_mb * 1024 * 1024)
          * (this.config.events.rotate_count + 1),
        compression: this.config.events.compress ? 'gzip' : 'none',
      },
      auditRecords: {
        canonicalStore: 'SQLite task_events',
        lifecycleAudit: 'lifecycle-audit.jsonl',
        cleanupEligible: false,
        note: 'Canonical task events and lifecycle audit records are outside log cleanup candidates and are retained as audit evidence.',
      },
    };
    let protectedCount = 0;
    let skippedCount = 0;
    const now = this.now();

    const runsRoot = roots.find((root) => root.kind === 'runs');
    if (!runsRoot) {
      warnings.push('runs directory is unavailable; no task-scoped cleanup candidates can be planned');
      return {
        generatedAt: new Date(now).toISOString(),
        candidateCount: 0,
        candidateBytes: 0,
        protectedCount,
        skippedCount,
        candidates,
        inventory,
        mode: 'dry_run',
        warnings,
      };
    }

    const runEntries = await fs.readdir(runsRoot.configuredPath, { withFileTypes: true });
    for (const entry of runEntries) {
      if (!entry.isDirectory() || !/^run_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
      const runDir = path.join(runsRoot.configuredPath, entry.name);
      const dirStat = await fs.lstat(runDir).catch(() => null);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const realDir = await fs.realpath(runDir).catch(() => '');
      if (!realDir || !isWithin(runsRoot.realPath, realDir)) continue;
      runFolderIds.push(entry.name);
      const task = this.stateStore.getTask(entry.name);
      if (task) runTasks.set(entry.name, task);
    }

    const taskForOutputName = (filename: string): TaskRecord | null => {
      for (const [runId, task] of runTasks) {
        if (filename.startsWith(runId + '_')) return task;
      }
      return null;
    };

    for (const root of roots) {
      if (root.kind === 'runs') {
        for (const runId of runFolderIds) {
          const task = runTasks.get(runId) ?? null;
          const runDir = path.join(root.configuredPath, runId);
          const entries = await fs.readdir(runDir, { withFileTypes: true }).catch(() => []);
          const taskProtected = task ? this.isTaskProtected(task, pins) : false;
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            const absolutePath = path.join(runDir, entry.name);
            let stat;
            try {
              stat = await fs.lstat(absolutePath);
            } catch (error) {
              skippedCount += 1;
              warnings.push('Skipped unreadable run log entry for ' + runId + ' (' + entry.name + '): '
                + ((error as NodeJS.ErrnoException).code ?? 'filesystem_error'));
              continue;
            }
            if (stat.isSymbolicLink() || !stat.isFile()) {
              skippedCount += 1;
              warnings.push('Skipped non-regular run log entry for ' + runId + ' (' + entry.name + ')');
              continue;
            }
            const spec = this.candidateKind('runs', entry.name, entry.name);
            if (!spec) continue;

            const classInventory = spec.kind === 'worker_log' ? inventory.workerLogs : inventory.eventLogs;
            classInventory.fileCount += 1;
            classInventory.totalBytes += stat.size;

            try {
              const handle = await fs.open(absolutePath, 'r');
              try {
                if (spec.kind === 'event_log' && !entry.name.endsWith('.gz') && stat.size > 0) {
                  const lastByte = Buffer.alloc(1);
                  const read = await handle.read(lastByte, 0, 1, stat.size - 1);
                  if (read.bytesRead !== 1 || lastByte[0] !== 0x0a) {
                    skippedCount += 1;
                    warnings.push('Skipped incomplete event JSONL mirror for ' + runId
                      + ' (' + entry.name + '); canonical SQLite task_events remains authoritative');
                    continue;
                  }
                }
              } finally {
                await handle.close();
              }
            } catch (error) {
              skippedCount += 1;
              warnings.push('Skipped unreadable or locked log file for ' + runId + ' (' + entry.name + '): '
                + ((error as NodeJS.ErrnoException).code ?? 'filesystem_error'));
              continue;
            }

            if (!task) {
              skippedCount += 1;
              warnings.push('Skipped orphaned log file without a task record for ' + runId
                + ' (' + entry.name + ')');
              continue;
            }
            if (now - stat.mtimeMs < daysToMs(spec.retentionDays)) {
              skippedCount += 1;
              continue;
            }
            if (taskProtected) {
              protectedCount += 1;
              continue;
            }
            const realPath = await fs.realpath(absolutePath).catch(() => '');
            if (!realPath || !isWithin(root.realPath, realPath)) {
              skippedCount += 1;
              continue;
            }
            const relativePath = path.relative(this.userDataDir, absolutePath);
            if (!isWithin(this.userDataDir, path.resolve(this.userDataDir, relativePath))) {
              skippedCount += 1;
              continue;
            }
            candidates.push({
              rootKind: 'runs',
              relativePath,
              path: absolutePath,
              runId,
              kind: spec.kind,
              sizeBytes: stat.size,
              mtimeMs: stat.mtimeMs,
              retentionDays: spec.retentionDays,
            });
          }
        }
      } else {
        const files: Array<{ absolutePath: string; relativeToRoot: string; sizeBytes: number; mtimeMs: number }> = [];
        await this.collectFiles(root.configuredPath, root, files);
        for (const file of files) {
          const basename = path.basename(file.absolutePath);
          let task: TaskRecord | null = null;
          if (root.kind === 'outputs') task = taskForOutputName(basename);
          else if (basename.endsWith('.md')) {
            const runId = basename.slice(0, -3);
            task = runTasks.get(runId) ?? null;
          }
          if (!task) {
            skippedCount += 1;
            continue;
          }
          const spec = this.candidateKind(root.kind, file.relativeToRoot, basename);
          if (!spec) continue;
          if (now - file.mtimeMs < daysToMs(spec.retentionDays)) {
            skippedCount += 1;
            continue;
          }
          if (this.isTaskProtected(task, pins)) {
            protectedCount += 1;
            continue;
          }
          const relativePath = path.relative(this.userDataDir, file.absolutePath);
          if (!isWithin(this.userDataDir, path.resolve(this.userDataDir, relativePath))) {
            skippedCount += 1;
            continue;
          }
          candidates.push({
            rootKind: root.kind,
            relativePath,
            path: file.absolutePath,
            runId: task.runId,
            kind: spec.kind,
            sizeBytes: file.sizeBytes,
            mtimeMs: file.mtimeMs,
            retentionDays: spec.retentionDays,
          });
        }
      }
    }

    return {
      generatedAt: new Date(now).toISOString(),
      candidateCount: candidates.length,
      candidateBytes: candidates.reduce((sum, candidate) => sum + candidate.sizeBytes, 0),
      protectedCount,
      skippedCount,
      candidates: candidates.sort((a, b) => a.mtimeMs - b.mtimeMs),
      inventory,
      mode: 'dry_run',
      warnings,
    };
  }

  private rootForKind(roots: ManagedRoot[], kind: RootKind): ManagedRoot {
    const root = roots.find((candidate) => candidate.kind === kind);
    if (!root) throw new Error('Managed directory unavailable: ' + kind);
    return root;
  }

  private async safeResolveManagedFile(
    relativePath: string,
    rootKind: RootKind,
    allowMissingFinal = false,
  ): Promise<string> {
    if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]+/).includes('..')) {
      throw new Error('Unsafe lifecycle path');
    }
    const warnings: string[] = [];
    const roots = await this.getManagedRoots(warnings);
    const root = this.rootForKind(roots, rootKind);
    const absolutePath = path.resolve(this.userDataDir, relativePath);
    if (!isWithin(this.userDataDir, absolutePath) || !isWithin(root.configuredPath, absolutePath)) {
      throw new Error('Lifecycle path escapes managed directory');
    }

    const relativeToRoot = path.relative(root.configuredPath, absolutePath);
    const parts = relativeToRoot.split(path.sep).filter(Boolean);
    let current = root.configuredPath;
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]!);
      const isFinal = index === parts.length - 1;
      const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (isFinal && allowMissingFinal && error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) break;
      if (stat.isSymbolicLink()) throw new Error('Refusing symlink in lifecycle path');
      if (!isFinal && !stat.isDirectory()) throw new Error('Invalid lifecycle path component');
      if (isFinal && !stat.isFile()) throw new Error('Lifecycle path is not a regular file');
    }

    const parentReal = await fs.realpath(path.dirname(absolutePath));
    if (!isWithin(root.realPath, parentReal)) {
      throw new Error('Lifecycle path resolves outside managed root');
    }
    const finalStat = await fs.lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (allowMissingFinal && error.code === 'ENOENT') return null;
      throw error;
    });
    if (finalStat?.isSymbolicLink() || (finalStat && !finalStat.isFile())) {
      throw new Error('Refusing non-regular lifecycle file');
    }
    return absolutePath;
  }

  private async writeManifest(jobDir: string, manifest: QuarantineManifest): Promise<void> {
    const manifestPath = path.join(jobDir, 'manifest.json');
    const tempPath = manifestPath + '.tmp-' + randomUUID();
    await fs.writeFile(tempPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, manifestPath);
  }

  async quarantineSessionFiles(
    sessionId: string,
    files: SessionQuarantineFile[],
  ): Promise<{
    jobId: string | null;
    movedCount: number;
    movedBytes: number;
    quarantineUntil: string | null;
    failures: Array<{ path: string; error: string }>;
  }> {
    if (files.length === 0) {
      return { jobId: null, movedCount: 0, movedBytes: 0, quarantineUntil: null, failures: [] };
    }
    if (!this.config.enabled) throw new Error('Lifecycle manager is disabled by configuration');
    await this.ensureQuarantineDir();
    const jobId = 'cleanup_' + new Date(this.now()).toISOString().replace(/[-:.TZ]/g, '') + '_' + randomUUID().slice(0, 8);
    const jobDir = path.join(this.quarantineDir, jobId);
    await fs.mkdir(jobDir, { recursive: false });
    await fs.mkdir(path.join(jobDir, 'payload'), { recursive: false });
    const quarantineUntil = new Date(this.now() + daysToMs(this.config.quarantine_days)).toISOString();
    const manifest: QuarantineManifest = {
      version: 1,
      jobId,
      createdAt: new Date(this.now()).toISOString(),
      quarantineUntil,
      status: 'quarantined',
      entries: [],
    };
    await this.writeManifest(jobDir, manifest);

    let movedCount = 0;
    let movedBytes = 0;
    const failures: Array<{ path: string; error: string }> = [];
    for (let index = 0; index < files.length; index += 1) {
      const candidate = files[index]!;
      try {
        const source = await this.safeResolveManagedFile(candidate.relativePath, candidate.rootKind);
        const stat = await fs.lstat(source);
        if (stat.size !== candidate.sizeBytes || stat.mtimeMs !== candidate.mtimeMs) {
          throw new Error('File changed since cleanup plan was generated');
        }
        const sha256 = await this.hashFile(source);
        const verifiedStat = await fs.lstat(source);
        if (verifiedStat.size !== stat.size || verifiedStat.mtimeMs !== stat.mtimeMs || verifiedStat.ino !== stat.ino) {
          throw new Error('File changed while quarantine identity was being recorded');
        }
        const payloadName = String(index).padStart(6, '0') + '_' + path.basename(source);
        const quarantineRelativePath = path.join('payload', payloadName);
        const target = path.join(jobDir, quarantineRelativePath);
        const manifestEntry: QuarantineEntry = {
          sourceRelativePath: candidate.relativePath,
          quarantineRelativePath,
          rootKind: candidate.rootKind,
          runId: candidate.runId,
          kind: candidate.kind,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256,
          status: 'pending',
        };
        manifest.entries.push(manifestEntry);
        await this.writeManifest(jobDir, manifest);
        try {
          await fs.rename(source, target);
          manifestEntry.status = 'quarantined';
          movedCount += 1;
          movedBytes += stat.size;
          await this.writeManifest(jobDir, manifest);
          await this.appendAudit({
            action: 'quarantined',
            jobId,
            sessionId,
            runId: candidate.runId,
            kind: candidate.kind,
            relativePath: candidate.relativePath,
            quarantineRelativePath,
            sizeBytes: stat.size,
            sha256,
          });
        } catch (error) {
          manifestEntry.status = 'failed';
          manifestEntry.error = String(error);
          await this.writeManifest(jobDir, manifest);
          throw error;
        }
      } catch (error) {
        failures.push({ path: path.resolve(this.userDataDir, candidate.relativePath), error: String(error) });
      }
    }
    if (failures.length > 0) manifest.status = 'partially_quarantined';
    await this.writeManifest(jobDir, manifest);
    return { jobId, movedCount, movedBytes, quarantineUntil, failures };
  }

  async recordSessionDeletion(event: {
    sessionId: string;
    mode: 'cleanup' | 'all';
    taskCount: number;
    jobId: string | null;
    quarantinedFileCount: number;
    quarantinedBytes: number;
  }): Promise<void> {
    await this.appendAudit({ action: 'session_deleted', ...event });
  }

  async run(options: { apply?: boolean; maxItems?: number; maxBytes?: number } = {}): Promise<LifecyclePlan | {
    jobId: string;
    movedCount: number;
    movedBytes: number;
    quarantineUntil: string;
    failures: Array<{ path: string; error: string }>;
    bounded_applied?: { appliedCount: number; appliedBytes: number; deferredCount: number };
  }> {
    if (!options.apply) return this.plan();
    if (!this.config.enabled) throw new Error('Lifecycle manager is disabled by configuration');

    const bounded = options.maxItems !== undefined || options.maxBytes !== undefined;
    let effectiveMaxItems = Infinity;
    let effectiveMaxBytes = Infinity;
    if (options.maxItems !== undefined) {
      if (!Number.isInteger(options.maxItems) || options.maxItems < 0) {
        throw new RangeError('maxItems must be a non-negative finite integer');
      }
      effectiveMaxItems = options.maxItems;
    }
    if (options.maxBytes !== undefined) {
      if (Number.isNaN(options.maxBytes) || !Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
        throw new RangeError('maxBytes must be a finite number greater than or equal to 0');
      }
      effectiveMaxBytes = options.maxBytes;
    }

    const plan = await this.plan();
    let candidates = plan.candidates;
    if (bounded) {
      const selected: LifecycleCandidate[] = [];
      let selectedBytes = 0;
      for (const candidate of plan.candidates) {
        if (selected.length + 1 > effectiveMaxItems) break;
        if (selectedBytes + candidate.sizeBytes > effectiveMaxBytes) break;
        selected.push(candidate);
        selectedBytes += candidate.sizeBytes;
      }
      candidates = selected;
    }
    await this.ensureQuarantineDir();
    const jobId = 'cleanup_' + new Date(this.now()).toISOString().replace(/[-:.TZ]/g, '') + '_' + randomUUID().slice(0, 8);
    const jobDir = path.join(this.quarantineDir, jobId);
    await fs.mkdir(jobDir, { recursive: false });
    await fs.mkdir(path.join(jobDir, 'payload'), { recursive: false });
    const quarantineUntil = new Date(this.now() + daysToMs(this.config.quarantine_days)).toISOString();
    const manifest: QuarantineManifest = {
      version: 1,
      jobId,
      createdAt: new Date(this.now()).toISOString(),
      quarantineUntil,
      status: 'quarantined',
      entries: [],
    };
    await this.writeManifest(jobDir, manifest);

    let movedBytes = 0;
    const failures: Array<{ path: string; error: string }> = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      try {
        const source = await this.safeResolveManagedFile(candidate.relativePath, candidate.rootKind);
        const stat = await fs.lstat(source);
        if (stat.size !== candidate.sizeBytes || stat.mtimeMs !== candidate.mtimeMs) {
          throw new Error('File changed since cleanup plan was generated');
        }
        const latestTask = this.stateStore.getTask(candidate.runId);
        const pins = await this.readPinnedRuns();
        if (!latestTask || this.isTaskProtected(latestTask, pins)) {
          throw new Error('Task became protected after cleanup plan was generated');
        }

        const sha256 = await this.hashFile(source);
        const verifiedStat = await fs.lstat(source);
        if (
          verifiedStat.size !== stat.size ||
          verifiedStat.mtimeMs !== stat.mtimeMs ||
          verifiedStat.ino !== stat.ino
        ) {
          throw new Error('File changed while quarantine identity was being recorded');
        }
        const payloadName = String(index).padStart(6, '0') + '_' + path.basename(source);
        const quarantineRelativePath = path.join('payload', payloadName);
        const target = path.join(jobDir, quarantineRelativePath);
        const manifestEntry: QuarantineEntry = {
          sourceRelativePath: candidate.relativePath,
          quarantineRelativePath,
          rootKind: candidate.rootKind,
          runId: candidate.runId,
          kind: candidate.kind,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256,
          status: 'pending',
        };
        manifest.entries.push(manifestEntry);
        await this.writeManifest(jobDir, manifest);
        try {
          await fs.rename(source, target);
          manifestEntry.status = 'quarantined';
          movedBytes += stat.size;
          await this.writeManifest(jobDir, manifest);
          await this.appendAudit({
            action: 'quarantined',
            jobId,
            runId: candidate.runId,
            kind: candidate.kind,
            relativePath: candidate.relativePath,
            quarantineRelativePath,
            sizeBytes: stat.size,
            sha256,
          });
        } catch (error) {
          manifestEntry.status = 'failed';
          manifestEntry.error = String(error);
          await this.writeManifest(jobDir, manifest);
          throw error;
        }
      } catch (error) {
        failures.push({ path: candidate.path, error: String(error) });
      }
    }
    if (failures.length > 0) manifest.status = 'partially_quarantined';
    await this.writeManifest(jobDir, manifest);

    const result = {
      jobId,
      movedCount: manifest.entries.length,
      movedBytes,
      quarantineUntil,
      failures,
    };
    if (!bounded) return result;

    const appliedEntries = manifest.entries.filter((entry) => entry.status === 'quarantined');
    const boundedApplied = {
      appliedCount: appliedEntries.length,
      appliedBytes: appliedEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
      deferredCount: (await this.plan()).candidateCount,
    };
    await this.appendAudit({
      action: 'bounded_apply',
      jobId,
      bounded: {
        maxItems: effectiveMaxItems === Infinity ? null : effectiveMaxItems,
        maxBytes: effectiveMaxBytes === Infinity ? null : effectiveMaxBytes,
        appliedCount: boundedApplied.appliedCount,
        appliedBytes: boundedApplied.appliedBytes,
        deferredCount: boundedApplied.deferredCount,
      },
    });
    return { ...result, bounded_applied: boundedApplied };
  }

  private async readManifest(jobId: string): Promise<{ jobDir: string; manifest: QuarantineManifest }> {
    if (!/^cleanup_[A-Za-z0-9_-]+$/.test(jobId)) throw new Error('Invalid cleanup job ID');
    const dataReal = await this.assertUserDataDir();
    const quarantineStat = await fs.lstat(this.quarantineDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('Quarantine directory not found');
      throw error;
    });
    if (quarantineStat.isSymbolicLink() || !quarantineStat.isDirectory()) throw new Error('Invalid quarantine directory');
    const quarantineReal = await fs.realpath(this.quarantineDir);
    if (!isWithin(dataReal, quarantineReal)) throw new Error('Quarantine directory escapes user data directory');

    const jobDir = path.join(this.quarantineDir, jobId);
    const jobStat = await fs.lstat(jobDir);
    if (jobStat.isSymbolicLink() || !jobStat.isDirectory()) throw new Error('Invalid quarantine job directory');
    const jobReal = await fs.realpath(jobDir);
    if (!isWithin(quarantineReal, jobReal)) throw new Error('Quarantine job escapes quarantine directory');
    const manifestPath = path.join(jobDir, 'manifest.json');
    const manifestStat = await fs.lstat(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) throw new Error('Invalid quarantine manifest');
    const manifest = parseJson<QuarantineManifest>(await fs.readFile(manifestPath, 'utf8'), 'quarantine manifest');
    if (
      manifest.version !== 1 ||
      manifest.jobId !== jobId ||
      !Array.isArray(manifest.entries) ||
      !['quarantined', 'partially_quarantined', 'restored', 'partially_purged', 'purged'].includes(manifest.status) ||
      typeof manifest.quarantineUntil !== 'string' ||
      !Number.isFinite(Date.parse(manifest.quarantineUntil))
    ) {
      throw new Error('Unsupported or mismatched quarantine manifest');
    }
    const seenPayloads = new Set<string>();
    for (const entry of manifest.entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !['runs', 'outputs', 'conversations'].includes(entry.rootKind) ||
        !['worker_log', 'event_log', 'output_mirror', 'conversation', 'request_file', 'result_file', 'artifact'].includes(entry.kind) ||
        !['pending', 'quarantined', 'restored', 'failed', 'purge_pending', 'purged'].includes(entry.status) ||
        typeof entry.sourceRelativePath !== 'string' ||
        typeof entry.quarantineRelativePath !== 'string' ||
        typeof entry.runId !== 'string' ||
        !Number.isFinite(entry.sizeBytes) ||
        !Number.isFinite(entry.mtimeMs)
      ) {
        throw new Error('Invalid quarantine manifest entry');
      }
      if (
        path.isAbsolute(entry.quarantineRelativePath) ||
        entry.quarantineRelativePath.split(/[\\/]+/).includes('..') ||
        !entry.quarantineRelativePath.startsWith('payload' + path.sep)
      ) {
        throw new Error('Unsafe path in quarantine manifest');
      }
      if (seenPayloads.has(entry.quarantineRelativePath)) {
        throw new Error('Duplicate payload path in quarantine manifest');
      }
      seenPayloads.add(entry.quarantineRelativePath);
      if (entry.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        throw new Error('Invalid SHA-256 in quarantine manifest');
      }
    }
    return { jobDir, manifest };
  }

  async listQuarantineJobs(): Promise<Array<{
    jobId: string;
    createdAt: string;
    quarantineUntil: string;
    status: QuarantineManifest['status'];
    totalEntries: number;
    quarantinedCount: number;
    quarantinedBytes: number;
    expired: boolean;
  }>> {
    const quarantineStat = await fs.lstat(this.quarantineDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!quarantineStat || quarantineStat.isSymbolicLink() || !quarantineStat.isDirectory()) return [];
    const entries = await fs.readdir(this.quarantineDir, { withFileTypes: true });
    const now = this.now();
    const jobs: Array<{
      jobId: string;
      createdAt: string;
      quarantineUntil: string;
      status: QuarantineManifest['status'];
      totalEntries: number;
      quarantinedCount: number;
      quarantinedBytes: number;
      expired: boolean;
    }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^cleanup_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
      try {
        const { manifest } = await this.readManifest(entry.name);
        let quarantinedCount = 0;
        let quarantinedBytes = 0;
        for (const item of manifest.entries) {
          if (item.status === 'quarantined' || item.status === 'pending') {
            quarantinedCount += 1;
            quarantinedBytes += item.sizeBytes;
          }
        }
        jobs.push({
          jobId: manifest.jobId,
          createdAt: manifest.createdAt,
          quarantineUntil: manifest.quarantineUntil,
          status: manifest.status,
          totalEntries: manifest.entries.length,
          quarantinedCount,
          quarantinedBytes,
          expired: Date.parse(manifest.quarantineUntil) <= now,
        });
      } catch {
        // skip corrupted or foreign directories
      }
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return jobs;
  }

  async restore(jobId: string): Promise<{ jobId: string; restoredCount: number; failures: Array<{ path: string; error: string }> }> {
    const { jobDir, manifest } = await this.readManifest(jobId);
    const failures: Array<{ path: string; error: string }> = [];
    let restoredCount = 0;
    for (const entry of manifest.entries) {
      if (entry.status !== 'quarantined' && entry.status !== 'pending') continue;
      try {
        const source = path.resolve(jobDir, entry.quarantineRelativePath);
        if (!isWithin(path.join(jobDir, 'payload'), source)) throw new Error('Unsafe quarantine payload path');
        const payloadDir = path.join(jobDir, 'payload');
        const payloadDirStat = await fs.lstat(payloadDir);
        if (payloadDirStat.isSymbolicLink() || !payloadDirStat.isDirectory()) {
          throw new Error('Invalid quarantine payload directory');
        }
        const payloadDirReal = await fs.realpath(payloadDir);
        const jobDirReal = await fs.realpath(jobDir);
        if (!isWithin(jobDirReal, payloadDirReal)) throw new Error('Quarantine payload escapes job directory');
        const payloadStat = await fs.lstat(source);
        if (payloadStat.isSymbolicLink() || !payloadStat.isFile()) throw new Error('Invalid quarantined payload');
        if (entry.status === 'pending') {
          entry.status = 'quarantined';
          await this.writeManifest(jobDir, manifest);
        }
        const destination = await this.safeResolveManagedFile(entry.sourceRelativePath, entry.rootKind, true);
        if (await fs.lstat(destination).then(() => true).catch(() => false)) {
          throw new Error('Restore destination already exists; refusing to overwrite');
        }
        await fs.rename(source, destination);
        entry.status = 'restored';
        restoredCount += 1;
        await this.writeManifest(jobDir, manifest);
      } catch (error) {
        failures.push({ path: entry.sourceRelativePath, error: String(error) });
      }
    }
    manifest.status = manifest.entries.every((entry) => entry.status === 'restored') ? 'restored' : 'partially_quarantined';
    await this.writeManifest(jobDir, manifest);
    return { jobId, restoredCount, failures };
  }

  async purgePlan(): Promise<PurgePlan> {
    const warnings: string[] = [];
    const candidates: PurgeCandidate[] = [];
    const now = this.now();
    const quarantineStat = await fs.lstat(this.quarantineDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!quarantineStat) {
      return {
        generatedAt: new Date(now).toISOString(),
        eligibleJobCount: 0,
        candidateCount: 0,
        candidateBytes: 0,
        waitingJobCount: 0,
        skippedCount: 0,
        candidates,
        warnings,
      };
    }
    if (quarantineStat.isSymbolicLink() || !quarantineStat.isDirectory()) {
      throw new Error('Quarantine root must be a real directory');
    }
    const dataReal = await this.assertUserDataDir();
    const quarantineReal = await fs.realpath(this.quarantineDir);
    if (!isWithin(dataReal, quarantineReal) || quarantineReal === dataReal) {
      throw new Error('Quarantine root escapes user_data_dir');
    }

    const jobs = await fs.readdir(this.quarantineDir, { withFileTypes: true });
    let eligibleJobCount = 0;
    let waitingJobCount = 0;
    let skippedCount = 0;

    for (const job of jobs) {
      if (!job.isDirectory() || !/^cleanup_[A-Za-z0-9_-]+$/.test(job.name)) continue;
      try {
        const { jobDir, manifest } = await this.readManifest(job.name);
        const until = Date.parse(manifest.quarantineUntil);
        if (until > now) {
          waitingJobCount += 1;
          continue;
        }

        let eligibleInJob = 0;
        for (const entry of manifest.entries) {
          if (entry.status !== 'quarantined' && entry.status !== 'purge_pending') continue;
          if (!entry.sha256) {
            skippedCount += 1;
            warnings.push(job.name + ': skipped legacy entry without SHA-256 (' + entry.sourceRelativePath + ')');
            continue;
          }

          try {
            const payloadPath = await this.safeQuarantinePayloadPath(
              jobDir,
              entry.quarantineRelativePath,
              true,
            );
            const stat = await fs.lstat(payloadPath).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });
            let pendingCompletion = false;
            if (!stat) {
              if (entry.status !== 'purge_pending') {
                throw new Error('Quarantined payload is missing');
              }
              pendingCompletion = true;
            } else {
              if (stat.size !== entry.sizeBytes || stat.mtimeMs !== entry.mtimeMs) {
                throw new Error('Quarantined payload metadata changed');
              }
              const actualHash = await this.hashFile(payloadPath);
              if (actualHash !== entry.sha256) {
                throw new Error('Quarantined payload SHA-256 mismatch');
              }
            }

            candidates.push({
              jobId: manifest.jobId,
              runId: entry.runId,
              kind: entry.kind,
              relativePath: entry.sourceRelativePath,
              quarantineRelativePath: entry.quarantineRelativePath,
              sizeBytes: pendingCompletion ? 0 : entry.sizeBytes,
              quarantineUntil: manifest.quarantineUntil,
              pendingCompletion,
            });
            eligibleInJob += 1;
          } catch (error) {
            skippedCount += 1;
            warnings.push(job.name + ': skipped ' + entry.sourceRelativePath + ': ' + String(error));
          }
        }
        if (eligibleInJob > 0) eligibleJobCount += 1;
      } catch (error) {
        skippedCount += 1;
        warnings.push(job.name + ': ' + String(error));
      }
    }

    return {
      generatedAt: new Date(now).toISOString(),
      eligibleJobCount,
      candidateCount: candidates.length,
      candidateBytes: candidates.reduce((sum, candidate) => sum + candidate.sizeBytes, 0),
      waitingJobCount,
      skippedCount,
      candidates,
      warnings,
    };
  }

  async purge(options: { apply?: boolean } = {}): Promise<PurgePlan | {
    purgedCount: number;
    purgedBytes: number;
    completedJobs: number;
    failures: Array<{ jobId: string; path: string; error: string }>;
  }> {
    const plan = await this.purgePlan();
    if (!options.apply) return plan;
    if (!this.config.enabled) throw new Error('Lifecycle manager is disabled by configuration');

    let purgedCount = 0;
    let purgedBytes = 0;
    const failures: Array<{ jobId: string; path: string; error: string }> = [];
    const touchedJobs = new Set<string>();

    for (const candidate of plan.candidates) {
      touchedJobs.add(candidate.jobId);
      try {
        const { jobDir, manifest } = await this.readManifest(candidate.jobId);
        if (Date.parse(manifest.quarantineUntil) > this.now()) {
          throw new Error('Quarantine recovery window has not expired');
        }
        const entry = manifest.entries.find(
          (item) => item.quarantineRelativePath === candidate.quarantineRelativePath,
        );
        if (!entry || (entry.status !== 'quarantined' && entry.status !== 'purge_pending')) {
          continue;
        }
        if (!entry.sha256) throw new Error('Refusing permanent purge without a recorded SHA-256');

        const payloadPath = await this.safeQuarantinePayloadPath(
          jobDir,
          entry.quarantineRelativePath,
          true,
        );
        const stat = await fs.lstat(payloadPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });

        if (entry.status === 'quarantined') {
          if (!stat) throw new Error('Quarantined payload disappeared before purge');
          if (stat.size !== entry.sizeBytes || stat.mtimeMs !== entry.mtimeMs) {
            throw new Error('Quarantined payload metadata changed before purge');
          }
          const actualHash = await this.hashFile(payloadPath);
          if (actualHash !== entry.sha256) {
            throw new Error('Quarantined payload SHA-256 mismatch before purge');
          }
          entry.status = 'purge_pending';
          await this.writeManifest(jobDir, manifest);
          await this.appendAudit({
            action: 'purge_pending',
            jobId: candidate.jobId,
            runId: entry.runId,
            kind: entry.kind,
            relativePath: entry.sourceRelativePath,
            quarantineRelativePath: entry.quarantineRelativePath,
            sizeBytes: entry.sizeBytes,
            sha256: entry.sha256,
          });
        } else if (stat) {
          if (stat.size !== entry.sizeBytes || stat.mtimeMs !== entry.mtimeMs) {
            throw new Error('Payload changed during a previously interrupted purge');
          }
          const actualHash = await this.hashFile(payloadPath);
          if (actualHash !== entry.sha256) {
            throw new Error('Payload SHA-256 mismatch during purge retry');
          }
        }

        // A missing file with purge_pending means a previous invocation completed unlink
        // but crashed before persisting the final manifest state.
        if (stat) {
          const latest = await fs.lstat(payloadPath);
          if (
            latest.isSymbolicLink() ||
            !latest.isFile() ||
            latest.ino !== stat.ino ||
            latest.dev !== stat.dev
          ) {
            throw new Error('Quarantine payload identity changed immediately before unlink');
          }
          await fs.unlink(payloadPath);
          purgedBytes += entry.sizeBytes;
        }

        entry.status = 'purged';
        delete entry.error;
        await this.writeManifest(jobDir, manifest);
        purgedCount += 1;
        await this.appendAudit({
          action: 'purged',
          jobId: candidate.jobId,
          runId: entry.runId,
          kind: entry.kind,
          relativePath: entry.sourceRelativePath,
          quarantineRelativePath: entry.quarantineRelativePath,
          sizeBytes: entry.sizeBytes,
          sha256: entry.sha256,
          recoveredAfterInterruptedPurge: !stat,
        });
      } catch (error) {
        failures.push({
          jobId: candidate.jobId,
          path: candidate.relativePath,
          error: String(error),
        });
      }
    }

    let completedJobs = 0;
    for (const jobId of touchedJobs) {
      try {
        const { jobDir, manifest } = await this.readManifest(jobId);
        const allFinalized = manifest.entries.every(
          (entry) => entry.status === 'purged' || entry.status === 'restored',
        );
        if (allFinalized && manifest.entries.some((entry) => entry.status === 'purged')) {
          manifest.status = 'purged';
          completedJobs += 1;
        } else if (manifest.entries.every((entry) => entry.status === 'restored')) {
          manifest.status = 'restored';
        } else if (manifest.entries.some((entry) => entry.status === 'purged' || entry.status === 'purge_pending')) {
          manifest.status = 'partially_purged';
        }
        await this.writeManifest(jobDir, manifest);
      } catch (error) {
        failures.push({ jobId, path: 'manifest.json', error: String(error) });
      }
    }

    return { purgedCount, purgedBytes, completedJobs, failures };
  }

  private async directoryStats(rootPath: string): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const stat = await fs.lstat(full).catch(() => null);
        if (!stat || stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) await walk(full);
        else if (stat.isFile()) {
          files += 1;
          bytes += stat.size;
        }
      }
    };
    await walk(rootPath);
    return { files, bytes };
  }

  async status(): Promise<{
    enabled: boolean;
    dryRunByDefault: boolean;
    roots: Record<RootKind, { path: string; files: number; bytes: number }>;
    filesystem: {
      probePath: string;
      totalBytes: number;
      capacityUsedBytes: number;
      freeBytes: number;
      availableBytes: number;
      usedPercent: number;
      level: DiskPressureLevel;
      sampledAt: string;
      thresholds: {
        warningPercent: number;
        cleanupPercent: number;
        emergencyPercent: number;
      };
    } | null;
    quarantineJobs: number;
    quarantineDays: number;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const roots = await this.getManagedRoots(warnings);
    const result = {} as Record<RootKind, { path: string; files: number; bytes: number }>;
    for (const kind of ['runs', 'outputs', 'conversations'] as const) {
      const root = roots.find((item) => item.kind === kind);
      const stats = root ? await this.directoryStats(root.configuredPath) : { files: 0, bytes: 0 };
      result[kind] = { path: root?.configuredPath ?? '', ...stats };
    }
    let quarantineJobs = 0;
    const quarantineStat = await fs.lstat(this.quarantineDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (quarantineStat?.isSymbolicLink() || (quarantineStat && !quarantineStat.isDirectory())) {
      warnings.push('Quarantine path is not a regular directory; skipped');
    }
    const jobs = quarantineStat && !quarantineStat.isSymbolicLink() && quarantineStat.isDirectory()
      ? await fs.readdir(this.quarantineDir, { withFileTypes: true })
      : [];
    for (const entry of jobs) {
      if (!entry.isDirectory() || !/^cleanup_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
      const stat = await fs.lstat(path.join(this.quarantineDir, entry.name)).catch(() => null);
      if (stat?.isDirectory() && !stat.isSymbolicLink()) quarantineJobs += 1;
    }

    let filesystem: Awaited<ReturnType<LifecycleManager['status']>>['filesystem'] = null;
    try {
      const safeDataDir = await this.assertUserDataDir();
      const stats = await fs.statfs(safeDataDir);
      const totalBlocks = Number(stats.blocks);
      const freeBlocks = Number(stats.bfree);
      const availableBlocks = Number(stats.bavail);
      const blockSize = Number(stats.bsize);
      if (!Number.isFinite(totalBlocks) || !Number.isFinite(freeBlocks)
        || !Number.isFinite(availableBlocks) || !Number.isFinite(blockSize)
        || totalBlocks <= 0 || blockSize <= 0
        || freeBlocks < 0 || freeBlocks > totalBlocks
        || availableBlocks < 0 || availableBlocks > totalBlocks) {
        throw new Error('Invalid filesystem capacity values');
      }

      const totalBytes = Math.round(totalBlocks * blockSize);
      const freeBytes = Math.round(freeBlocks * blockSize);
      const availableBytes = Math.round(availableBlocks * blockSize);
      // Use unprivileged available blocks so the percentage reflects actual
      // headroom available to KestrelDock, including filesystem-reserved space.
      const capacityUsedBytes = Math.max(0, totalBytes - availableBytes);
      const usedPercent = Math.round((capacityUsedBytes / totalBytes) * 1000) / 10;
      filesystem = {
        probePath: safeDataDir,
        totalBytes,
        capacityUsedBytes,
        freeBytes,
        availableBytes,
        usedPercent,
        level: classifyDiskPressure(usedPercent, this.config.disk),
        sampledAt: new Date(this.now()).toISOString(),
        thresholds: {
          warningPercent: this.config.disk.warning_percent,
          cleanupPercent: this.config.disk.cleanup_percent,
          emergencyPercent: this.config.disk.emergency_percent,
        },
      };
    } catch {
      warnings.push('Filesystem capacity could not be read; disk pressure thresholds are unavailable');
    }

    return {
      enabled: this.config.enabled,
      dryRunByDefault: this.config.dry_run,
      roots: result,
      filesystem,
      quarantineJobs,
      quarantineDays: this.config.quarantine_days,
      warnings,
    };
  }
}
