import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildSafeSubprocessEnv } from '../core/secret-hygiene.js';
import type {
  PlatformProvider,
  PreparedWorkspace,
  PressureLevel,
  ResourceMonitor,
  ResourceSnapshot,
  SandboxProvider,
  SandboxWrapOptions,
  SandboxWrappedCommand,
  WorkspacePrepareOptions,
  WorkspaceProvider,
} from '../core/types.js';

const execFileAsync = promisify(execFile);

/**
 * Platform workers share the central credential-safe environment builder.
 * Only the standard runtime base variables and explicit non-secret overrides pass.
 */
export function sanitizeWorkerEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    ...buildSafeSubprocessEnv(overrides),
    NO_COLOR: '1',
    CI: '1',
  };
}

export class NoopSandboxProvider implements SandboxProvider {
  public readonly name = 'none';

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand> {
    return {
      command,
      args,
      env: sanitizeWorkerEnv(options.env),
      sandboxed: false,
      sandboxType: 'none',
    };
  }
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? '').trim(),
    };
  }
}

const MAX_DIRTY_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024;

async function snapshotDirtyWorktreeInto(
  sourcePath: string,
  worktreePath: string,
  runId: string,
  untrackedPaths: string[] = [],
): Promise<void> {
  let patchContent: string;
  try {
    const diffResult = await execFileAsync('git', ['diff', '--binary', 'HEAD', '--'], {
      cwd: sourcePath,
      timeout: 15000,
      maxBuffer: MAX_DIRTY_PATCH_BYTES + 1024,
    });
    patchContent = diffResult.stdout;
  } catch (error) {
    const detail = error as { stderr?: string; message?: string };
    throw new Error(`Failed to capture tracked working-tree diff: ${detail.stderr ?? detail.message ?? 'unknown git error'}`);
  }
  if (Buffer.byteLength(patchContent, 'utf8') > MAX_DIRTY_PATCH_BYTES) {
    throw new Error(`Tracked working-tree diff exceeds ${MAX_DIRTY_PATCH_BYTES} bytes`);
  }
  if (patchContent.length > 0) {
    const safeRunId = runId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const patchPath = path.join(path.dirname(worktreePath), `.kdk-snapshot-${safeRunId}.patch`);
    try {
      await fs.writeFile(patchPath, patchContent, { encoding: 'utf8', flag: 'wx' });
      const applyRes = await runGit(worktreePath, ['apply', '--binary', '--whitespace=nowarn', patchPath]);
      if (!applyRes.ok) throw new Error(`Failed to apply tracked working-tree snapshot: ${applyRes.stderr}`);
    } finally {
      await fs.rm(patchPath, { force: true });
    }
  }
  if (untrackedPaths.length > 100) throw new Error('Dirty snapshot accepts at most 100 explicitly listed untracked files');
  let totalBytes = 0;
  const sourceRoot = await fs.realpath(sourcePath);
  for (const rawPath of untrackedPaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || path.isAbsolute(rawPath)) {
      throw new Error(`Invalid untracked snapshot path: ${String(rawPath)}`);
    }
    const normalized = path.normalize(rawPath);
    const segments = normalized.split(path.sep).map((segment) => segment.toLowerCase());
    const forbiddenSegment = segments.some((segment) =>
      segment === '..' || segment === '.git' || segment === 'node_modules' ||
      segment === 'node-compile-cache' || segment === '.cache' || segment === 'coverage' ||
      segment === '.ssh' || segment === '.aws' || segment === '.env' || segment.startsWith('.env.'),
    );
    const lowerName = path.basename(normalized).toLowerCase();
    if (normalized === '.' || normalized.startsWith(`..${path.sep}`) || forbiddenSegment ||
      /secret|token|credential/.test(lowerName) || /\.(pem|key|p12|pfx)$/i.test(lowerName)) {
      throw new Error(`Untracked snapshot path is not allowed: ${rawPath}`);
    }
    const sourceFile = path.resolve(sourceRoot, normalized);
    if (!sourceFile.startsWith(`${sourceRoot}${path.sep}`)) throw new Error(`Untracked snapshot path escapes source workspace: ${rawPath}`);
    const stat = await fs.lstat(sourceFile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Untracked snapshot path must be a regular file: ${rawPath}`);
    const realFile = await fs.realpath(sourceFile);
    if (!realFile.startsWith(`${sourceRoot}${path.sep}`)) throw new Error(`Untracked snapshot path resolves outside source workspace: ${rawPath}`);
    if (stat.size > MAX_SNAPSHOT_FILE_BYTES) throw new Error(`Untracked snapshot file exceeds ${MAX_SNAPSHOT_FILE_BYTES} bytes: ${rawPath}`);
    totalBytes += stat.size;
    if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) throw new Error(`Untracked snapshot files exceed ${MAX_SNAPSHOT_TOTAL_BYTES} bytes total`);
    const trackedRes = await runGit(sourceRoot, ['ls-files', '--error-unmatch', '--', normalized]);
    if (trackedRes.ok) throw new Error(`snapshot_untracked_paths only accepts untracked files: ${rawPath}`);
    const statusRes = await runGit(sourceRoot, ['status', '--porcelain', '--untracked-files=all', '--', normalized]);
    if (!statusRes.ok || !statusRes.stdout.startsWith('?? ')) throw new Error(`Snapshot path is not an untracked, non-ignored file: ${rawPath}`);
    const destination = path.resolve(worktreePath, normalized);
    if (!destination.startsWith(`${path.resolve(worktreePath)}${path.sep}`)) throw new Error(`Untracked snapshot destination escapes worktree: ${rawPath}`);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(realFile, destination);
  }
}

export class GitWorktreeWorkspaceProvider implements WorkspaceProvider {
  public readonly name: string;

  constructor(name = 'git_worktree_generic') {
    this.name = name;
  }

  public async prepare(options: WorkspacePrepareOptions): Promise<PreparedWorkspace> {
    const sourcePath = path.resolve(options.sourcePath);
    if (options.snapshotDirtyWorktree && options.writeAccess !== 'isolated_worktree') {
      throw new Error('Dirty working-tree snapshots are only supported for isolated_worktree roles');
    }
    await fs.access(sourcePath);

    const revRes = await runGit(sourcePath, ['rev-parse', 'HEAD']);
    const isGitRepo = revRes.ok && revRes.stdout.length > 0;
    const headRev = isGitRepo ? revRes.stdout : 'non-git';

    let isDirty = false;
    if (isGitRepo) {
      const statusRes = await runGit(sourcePath, ['status', '--porcelain']);
      isDirty = statusRes.ok && statusRes.stdout.length > 0;
    }

    // Isolated writable worktree (Phase 3 Writer / Phase 2 Tester)
    if (options.writeAccess === 'isolated_worktree') {
      if (!isGitRepo) {
        throw new Error(
          `isolated_worktree requires a git repository, got non-git path: ${sourcePath}`,
        );
      }
      const targetRev = options.baseRevision ?? headRev;
      const resolvedTargetRes = await runGit(sourcePath, ['rev-parse', targetRev]);
      if (!resolvedTargetRes.ok || !resolvedTargetRes.stdout) {
        throw new Error(`Unable to resolve isolated worktree base revision: ${targetRev}`);
      }
      const resolvedTargetRev = resolvedTargetRes.stdout;
      if (!options.snapshotDirtyWorktree && (options.snapshotUntrackedPaths?.length ?? 0) > 0) {
        throw new Error('snapshot_untracked_paths requires snapshot_dirty_worktree=true');
      }
      const worktreePath = path.join(options.workspacesDir, `wt-${options.runId}`);
      await fs.mkdir(options.workspacesDir, { recursive: true });
      const addRes = await runGit(sourcePath, [
        'worktree',
        'add',
        '--detach',
        worktreePath,
        resolvedTargetRev,
      ]);
      if (!addRes.ok) {
        throw new Error(`Failed to create git worktree at ${worktreePath}: ${addRes.stderr}`);
      }
      try {
        if (options.snapshotDirtyWorktree) {
          if (resolvedTargetRev !== headRev) {
            throw new Error('Dirty working-tree snapshots require base_revision to match the current HEAD');
          }
          await snapshotDirtyWorktreeInto(
            sourcePath,
            worktreePath,
            options.runId,
            options.snapshotUntrackedPaths ?? [],
          );
        }
      } catch (error) {
        await this.cleanupStaleWorktree(worktreePath, sourcePath);
        throw error;
      }
      return {
        workdir: worktreePath,
        sourcePath,
        baseRevision: resolvedTargetRev,
        isDirty: options.snapshotDirtyWorktree ? isDirty : false,
        isIsolatedWorktree: true,
        worktreePath,
        cleanup: async () => {
          await this.cleanupStaleWorktree(worktreePath, sourcePath);
        },
      };
    }

    // Read-only pinned revision snapshot when caller explicitly passes base_revision
    if (isGitRepo && options.baseRevision && options.baseRevision.trim().length > 0) {
      const resolvedRevRes = await runGit(sourcePath, ['rev-parse', options.baseRevision]);
      const resolvedRev = resolvedRevRes.ok ? resolvedRevRes.stdout : options.baseRevision;
      const repoHash = createHash('sha256').update(sourcePath).digest('hex').slice(0, 10);
      const shortRev = resolvedRev.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 16);
      const snapshotPath = path.join(
        options.workspacesDir,
        `ro-${repoHash}-${shortRev}-${options.runId.slice(0, 8)}`,
      );
      await fs.mkdir(options.workspacesDir, { recursive: true });
      const addRes = await runGit(sourcePath, [
        'worktree',
        'add',
        '--detach',
        snapshotPath,
        resolvedRev,
      ]);
      if (!addRes.ok) {
        throw new Error(
          `Failed to create readonly snapshot worktree for ${options.baseRevision}: ${addRes.stderr}`,
        );
      }
      return {
        workdir: snapshotPath,
        sourcePath,
        baseRevision: resolvedRev,
        isDirty: false,
        isIsolatedWorktree: true,
        worktreePath: snapshotPath,
        cleanup: async () => {
          await this.cleanupStaleWorktree(snapshotPath, sourcePath);
        },
      };
    }

    // Default Phase 1 read-only live workspace (enforced read-only by OS SandboxProvider)
    return {
      workdir: sourcePath,
      sourcePath,
      baseRevision: headRev,
      isDirty,
      isIsolatedWorktree: false,
      cleanup: async () => {
        // No worktree to remove
      },
    };
  }

  public async cleanupStaleWorktree(
    worktreePath: string,
    sourceRepoPath?: string,
  ): Promise<void> {
    if (sourceRepoPath) {
      await runGit(sourceRepoPath, ['worktree', 'remove', '--force', worktreePath]);
      await runGit(sourceRepoPath, ['worktree', 'prune']);
    }
    try {
      await fs.rm(worktreePath, { recursive: true, force: true });
    } catch {
      // Ignore already-deleted paths
    }
  }
}

export class GenericResourceMonitor implements ResourceMonitor {
  public readonly name = 'generic_os';

  public async sample(): Promise<ResourceSnapshot> {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const memoryUsedRatio = totalBytes > 0 ? (totalBytes - freeBytes) / totalBytes : 0;

    let pressureLevel: PressureLevel = 'normal';
    if (memoryUsedRatio >= 0.92) {
      pressureLevel = 'critical';
    } else if (memoryUsedRatio >= 0.82) {
      pressureLevel = 'warn';
    }

    return {
      pressureLevel,
      timestamp: new Date().toISOString(),
      memoryUsedRatio: Number(memoryUsedRatio.toFixed(4)),
      freeBytes,
      totalBytes,
      detail: `os.freemem ${(freeBytes / 1024 ** 3).toFixed(1)} GiB / ${(totalBytes / 1024 ** 3).toFixed(1)} GiB`,
    };
  }
}

export function createGenericPlatformProvider(): PlatformProvider {
  return {
    os: 'generic',
    sandbox: new NoopSandboxProvider(),
    workspace: new GitWorktreeWorkspaceProvider('git_worktree_generic'),
    resources: new GenericResourceMonitor(),
  };
}
