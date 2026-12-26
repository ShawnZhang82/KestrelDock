import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  PlatformProvider,
  PressureLevel,
  ResourceMonitor,
  ResourceSnapshot,
  SandboxProvider,
  SandboxWrapOptions,
  SandboxWrappedCommand,
} from '../core/types.js';
import { GitWorktreeWorkspaceProvider, sanitizeWorkerEnv } from './generic.js';
import { canonicalizeSandboxPaths } from './sandbox-paths.js';

const execFileAsync = promisify(execFile);

function escapeSeatbeltPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}


/**
 * macOS Seatbelt (sandbox-exec) SandboxProvider.
 * Enforces OS-kernel read-only filesystem isolation and outbound network lockdown
 * (loopback only for local inference engines).
 */
export class MacOSSandboxProvider implements SandboxProvider {
  public readonly name = 'macos_seatbelt';
  private readonly seatbeltBin = '/usr/bin/sandbox-exec';

  public async isAvailable(): Promise<boolean> {
    if (process.platform !== 'darwin') return false;
    try {
      await fsp.access(this.seatbeltBin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  public async wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand> {
    const available = await this.isAvailable();
    if (!available) {
      throw new Error(
        `macOS sandbox-exec is unavailable at ${this.seatbeltBin}; refusing to silently downgrade sandbox`,
      );
    }

    const { runDir: runDirReal, workdir: workdirReal } =
      canonicalizeSandboxPaths(options.workdir, options.runDir);
    // Keep OS temp files outside ~/.kestreldock: workspace policy intentionally
    // protects that configuration tree, while the worker still needs a writable
    // per-run temp area for os.tmpdir()-based tests and tooling.
    const sandboxTmpDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), `kestreldock-sandbox-${path.basename(runDirReal)}-`),
    );
    await fsp.chmod(sandboxTmpDir, 0o700);
    // macOS os.tmpdir() commonly resolves through /var -> /private/var, while
    // Seatbelt matches file-write* rules against canonical kernel paths.
    const sandboxTmpDirReal = await fsp.realpath(sandboxTmpDir);

    const writablePaths: string[] = [runDirReal, sandboxTmpDirReal];

    if (
      options.profile === 'worktree_rw_no_net' ||
      options.profile === 'workspace_test_no_net'
    ) {
      writablePaths.push(workdirReal);
    }

    const writableClauses = Array.from(new Set(writablePaths))
      .map((p) => `  (subpath "${escapeSeatbeltPath(p)}")`)
      .join('\n');

    // Default-allow read/exec for system libs, node/pi runtime, and repo reads,
    // while strictly denying all file writes outside allowed paths and denying
    // all external network access (loopback + unix sockets only).
    // Note: Seatbelt evaluates rules last-match-wins, so deny workdir BEFORE allowing runDir.
    const profileLines = [
      '(version 1)',
      '(allow default)',
      '(deny file-write*)',
      ...(options.profile === 'readonly_local_only'
        ? [`(deny file-write* (subpath "${escapeSeatbeltPath(workdirReal)}"))`]
        : []),
      '(allow file-write*',
      writableClauses,
      '  (literal "/dev/null")',
      '  (literal "/dev/zero")',
      '  (literal "/dev/tty")',
      '  (literal "/dev/dtracehelper")',
      ')',
      '(deny network-outbound)',
      '(allow network-outbound',
      '  (remote ip "localhost:*")',
      '  (remote unix-socket)',
      ')',
      '(deny network-inbound)',
      '(allow network-inbound',
      '  (local ip "localhost:*")',
      ')',
    ];

    const profileText = `${profileLines.join('\n')}\n`;
    const profileFile = path.join(runDirReal, 'seatbelt.sb');
    try {
      await fsp.writeFile(profileFile, profileText, 'utf8');
    } catch (error) {
      await Promise.all([
        fsp.rm(sandboxTmpDirReal, { recursive: true, force: true }),
        fsp.rm(profileFile, { force: true }),
      ]);
      throw error;
    }

    return {
      command: this.seatbeltBin,
      args: ['-f', profileFile, command, ...args],
      env: sanitizeWorkerEnv({
        ...options.env,
        TMPDIR: sandboxTmpDirReal,
        TMP: sandboxTmpDirReal,
        TEMP: sandboxTmpDirReal,
      }),
      sandboxed: true,
      sandboxType: `macos_seatbelt_loopback_only:${options.profile}`,
      cleanup: async () => {
        await Promise.all([
          fsp.rm(sandboxTmpDirReal, { recursive: true, force: true }),
          fsp.rm(profileFile, { force: true }),
        ]);
      },
    };
  }
}

export class MacOSWorkspaceProvider extends GitWorktreeWorkspaceProvider {
  constructor() {
    super('git_worktree_apfs');
  }

  public override async prepare(
    options: Parameters<GitWorktreeWorkspaceProvider['prepare']>[0],
  ): ReturnType<GitWorktreeWorkspaceProvider['prepare']> {
    const prepared = await super.prepare(options);
    if (prepared.isIsolatedWorktree && options.writeAccess === 'isolated_worktree') {
      // APFS Copy-on-Write instant dependency reuse (zero disk duplication)
      for (const depDir of ['node_modules', '.venv', 'venv']) {
        const src = path.join(prepared.sourcePath, depDir);
        const dest = path.join(prepared.workdir, depDir);
        if (fs.existsSync(src) && !fs.existsSync(dest)) {
          await this.cloneDependencyCow(src, dest);
        }
      }
    }
    return prepared;
  }

  /**
   * APFS Copy-on-Write clone helper for Phase 3 dependency reuse (node_modules, .venv).
   */
  public async cloneDependencyCow(srcDir: string, destDir: string): Promise<boolean> {
    try {
      await fsp.access(srcDir);
      await execFileAsync('cp', ['-cR', srcDir, destDir], { timeout: 15000 });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * macOS Unified Memory pressure monitor via `memory_pressure -Q`.
 */
export class MacOSResourceMonitor implements ResourceMonitor {
  public readonly name = 'macos_unified_mem';

  public async sample(): Promise<ResourceSnapshot> {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();

    try {
      const { stdout } = await execFileAsync('memory_pressure', ['-Q'], {
        timeout: 3000,
      });
      const match = stdout.match(/System-wide memory free percentage:\s*(\d+)%/i);
      if (match?.[1]) {
        const freePct = Number.parseInt(match[1], 10);
        const usedRatio = Number(((100 - freePct) / 100).toFixed(4));
        let pressureLevel: PressureLevel = 'normal';
        if (freePct <= 10) {
          pressureLevel = 'critical';
        } else if (freePct <= 22) {
          pressureLevel = 'warn';
        }
        return {
          pressureLevel,
          timestamp: new Date().toISOString(),
          memoryUsedRatio: usedRatio,
          freeBytes: Math.round((totalBytes * freePct) / 100),
          totalBytes,
          detail: `memory_pressure free=${freePct}%`,
        };
      }
    } catch {
      // Fallback to os.freemem below
    }

    const usedRatio = totalBytes > 0 ? (totalBytes - freeBytes) / totalBytes : 0;
    const pressureLevel: PressureLevel =
      usedRatio >= 0.92 ? 'critical' : usedRatio >= 0.82 ? 'warn' : 'normal';

    return {
      pressureLevel,
      timestamp: new Date().toISOString(),
      memoryUsedRatio: Number(usedRatio.toFixed(4)),
      freeBytes,
      totalBytes,
      detail: 'fallback os.freemem',
    };
  }
}

export function createMacOSPlatformProvider(useSeatbelt: boolean): PlatformProvider {
  return {
    os: 'macos',
    sandbox: useSeatbelt
      ? new MacOSSandboxProvider()
      : {
          name: 'none',
          isAvailable: async () => true,
          wrapCommand: async (command, args, options) => ({
            command,
            args,
            env: sanitizeWorkerEnv(options.env),
            sandboxed: false,
            sandboxType: 'none',
          }),
        },
    workspace: new MacOSWorkspaceProvider(),
    resources: new MacOSResourceMonitor(),
  };
}
