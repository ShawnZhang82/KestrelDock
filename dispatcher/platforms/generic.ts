import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
]);

/**
 * Strip host secrets (cloud API keys, tokens, credentials) before spawning local workers.
 */
export function sanitizeWorkerEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      clean[key] = val;
    }
  }
  return {
    ...clean,
    NO_COLOR: '1',
    CI: '1',
    ...overrides,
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

export class GitWorktreeWorkspaceProvider implements WorkspaceProvider {
  public readonly name: string;

  constructor(name = 'git_worktree_generic') {
    this.name = name;
  }

  public async prepare(options: WorkspacePrepareOptions): Promise<PreparedWorkspace> {
    const sourcePath = path.resolve(options.sourcePath);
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
      const worktreePath = path.join(options.workspacesDir, `wt-${options.runId}`);
      await fs.mkdir(options.workspacesDir, { recursive: true });
      const addRes = await runGit(sourcePath, [
        'worktree',
        'add',
        '--detach',
        worktreePath,
        targetRev,
      ]);
      if (!addRes.ok) {
        throw new Error(`Failed to create git worktree at ${worktreePath}: ${addRes.stderr}`);
      }
      return {
        workdir: worktreePath,
        sourcePath,
        baseRevision: targetRev,
        isDirty: false,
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
