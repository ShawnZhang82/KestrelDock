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

export function buildBwrapArgs(
  command: string,
  args: string[],
  options: SandboxWrapOptions,
): string[] {
  const { workdir, runDir } = canonicalizeSandboxPaths(options.workdir, options.runDir);
  const writableWorkdir =
    options.profile === 'worktree_rw_no_net' ||
    options.profile === 'workspace_test_no_net';
  // Keep full network-namespace isolation (--unshare-net) for test/post-pipeline runs,
  // but permit local loopback inference when a local model worker explicitly declares allowLoopbackPort.
  const needsLocalInferenceLoopback =
    options.profile === 'worktree_rw_no_net' &&
    typeof options.allowLoopbackPort === 'number' &&
    Number.isInteger(options.allowLoopbackPort) &&
    options.allowLoopbackPort > 0 &&
    options.allowLoopbackPort <= 65535;
  const noNetwork = writableWorkdir && !needsLocalInferenceLoopback;

  const bwrapArgs: string[] = [
    ...(noNetwork ? ['--unshare-net'] : []),
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--chmod',
    '1777',
    '/tmp',
    '--bind',
    runDir,
    runDir,
  ];

  if (writableWorkdir) {
    bwrapArgs.push('--bind', workdir, workdir);
  } else {
    bwrapArgs.push('--ro-bind', workdir, workdir);
  }

  bwrapArgs.push('--chdir', workdir, '--', command, ...args);
  return bwrapArgs;
}

/**
 * Linux Bubblewrap (`bwrap`) SandboxProvider.
 * Mounts root filesystem and target repository read-only for readonly roles while
 * granting isolated writable access only to `runDir` (and `workdir` for writable profiles).
 */
export class LinuxBwrapSandboxProvider implements SandboxProvider {
  public readonly name = 'linux_bwrap';
  private readonly bwrapBin: string;

  constructor(bwrapBin = 'bwrap') {
    this.bwrapBin = bwrapBin;
  }

  public async isAvailable(): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    try {
      // A version check is insufficient: unprivileged containers may have the
      // binary installed while user namespaces or required mounts are blocked.
      // Probe the same namespace and mount primitives used by buildBwrapArgs.
      await execFileAsync(
        this.bwrapBin,
        [
          '--unshare-net',
          '--unshare-pid',
          '--unshare-ipc',
          '--unshare-uts',
          '--die-with-parent',
          '--ro-bind',
          '/',
          '/',
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--tmpfs',
          '/tmp',
          '--chmod',
          '1777',
          '/tmp',
          '--',
          '/usr/bin/true',
        ],
        { timeout: 4000 },
      );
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
    if (!(await this.isAvailable())) {
      throw new Error(
        `Linux bubblewrap ('${this.bwrapBin}') is unavailable; refusing to silently downgrade sandbox`,
      );
    }

    // buildBwrapArgs mounts a fresh tmpfs at /tmp for each worker. Use that
    // namespace-local directory instead of the host ~/.kestreldock/runs tree.
    const sandboxTmp = '/tmp';

    return {
      command: this.bwrapBin,
      args: buildBwrapArgs(command, args, options),
      env: sanitizeWorkerEnv({
        ...options.env,
        TMPDIR: sandboxTmp,
        TMP: sandboxTmp,
        TEMP: sandboxTmp,
      }),
      sandboxed: true,
      // Only profiles explicitly named *_no_net receive a private network namespace.
      // readonly_local_only still retains host networking until a restricted local-inference
      // broker is available; it must not be described as outbound-isolated.
      sandboxType: `${
        options.profile === 'worktree_rw_no_net' || options.profile === 'workspace_test_no_net'
          ? (options.profile === 'worktree_rw_no_net' &&
              typeof options.allowLoopbackPort === 'number' &&
              Number.isInteger(options.allowLoopbackPort) &&
              options.allowLoopbackPort > 0 &&
              options.allowLoopbackPort <= 65535
              ? 'linux_bwrap_loopback_local_backend'
              : 'linux_bwrap_network_none')
          : 'linux_bwrap_host_network'
      }:${options.profile}`,
    };
  }
}

/**
 * Linux WorkspaceProvider with `cp --reflink=auto` CoW dependency cloning (Btrfs/XFS).
 */
export class LinuxReflinkWorkspaceProvider extends GitWorktreeWorkspaceProvider {
  constructor() {
    super('git_worktree_reflink');
  }

  public override async prepare(
    options: Parameters<GitWorktreeWorkspaceProvider['prepare']>[0],
  ): ReturnType<GitWorktreeWorkspaceProvider['prepare']> {
    const prepared = await super.prepare(options);
    if (prepared.isIsolatedWorktree && options.writeAccess === 'isolated_worktree') {
      for (const depDir of ['node_modules', '.venv', 'venv']) {
        const src = path.join(prepared.sourcePath, depDir);
        const dest = path.join(prepared.workdir, depDir);
        if (fs.existsSync(src) && !fs.existsSync(dest)) {
          try {
            await execFileAsync('cp', ['--reflink=auto', '-R', src, dest], {
              timeout: 20000,
            });
          } catch {
            // Non-fatal fallback
          }
        }
      }
    }
    return prepared;
  }
}

export interface ParsedGpuMem {
  gpuCount: number;
  usedMiB: number;
  totalMiB: number;
  peakUsedRatio: number;
}

export function parseNvidiaSmiCsv(stdout: string): ParsedGpuMem | null {
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  let usedMiB = 0;
  let totalMiB = 0;
  let peakRatio = 0;
  let count = 0;

  for (const line of lines) {
    const parts = line.split(',').map((p) => Number.parseFloat(p.trim()));
    const u = parts[0];
    const t = parts[1];
    if (u !== undefined && t !== undefined && Number.isFinite(u) && Number.isFinite(t) && t > 0) {
      usedMiB += u;
      totalMiB += t;
      peakRatio = Math.max(peakRatio, u / t);
      count += 1;
    }
  }

  if (count === 0 || totalMiB <= 0) return null;
  return {
    gpuCount: count,
    usedMiB,
    totalMiB,
    peakUsedRatio: Number(peakRatio.toFixed(4)),
  };
}

/**
 * NVIDIA GPU VRAM pressure monitor via `nvidia-smi` with host RAM fallback.
 */
export class NvidiaNvmlResourceMonitor implements ResourceMonitor {
  public readonly name = 'nvidia_nvml';

  public async sample(): Promise<ResourceSnapshot> {
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 3000 },
      );
      const parsed = parseNvidiaSmiCsv(stdout);
      if (parsed) {
        let pressureLevel: PressureLevel = 'normal';
        if (parsed.peakUsedRatio >= 0.92) pressureLevel = 'critical';
        else if (parsed.peakUsedRatio >= 0.82) pressureLevel = 'warn';
        const totalBytes = Math.round(parsed.totalMiB * 1024 * 1024);
        const freeBytes = Math.max(0, Math.round((parsed.totalMiB - parsed.usedMiB) * 1024 * 1024));
        return {
          pressureLevel,
          timestamp: new Date().toISOString(),
          memoryUsedRatio: parsed.peakUsedRatio,
          freeBytes,
          totalBytes,
          detail: `nvidia-smi gpus=${parsed.gpuCount} vram=${Math.round(parsed.usedMiB)}/${Math.round(parsed.totalMiB)} MiB (peak ${(parsed.peakUsedRatio * 100).toFixed(1)}%)`,
        };
      }
    } catch {
      // Fallback to host RAM below
    }

    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const usedRatio = totalBytes > 0 ? (totalBytes - freeBytes) / totalBytes : 0;
    const pressureLevel: PressureLevel =
      usedRatio >= 0.92 ? 'critical' : usedRatio >= 0.82 ? 'warn' : 'normal';
    return {
      pressureLevel,
      timestamp: new Date().toISOString(),
      memoryUsedRatio: Number(usedRatio.toFixed(4)),
      freeBytes,
      totalBytes,
      detail: 'fallback host os.freemem',
    };
  }
}

export function createLinuxPlatformProvider(options: {
  useBwrap: boolean;
  useNvml: boolean;
}): PlatformProvider {
  return {
    os: 'linux',
    sandbox: options.useBwrap
      ? new LinuxBwrapSandboxProvider()
      : {
          name: 'none',
          isAvailable: async () => true,
          wrapCommand: async (command, args, opts) => ({
            command,
            args,
            env: sanitizeWorkerEnv(opts.env),
            sandboxed: false,
            sandboxType: 'none',
          }),
        },
    workspace: new LinuxReflinkWorkspaceProvider(),
    resources: options.useNvml
      ? new NvidiaNvmlResourceMonitor()
      : {
          name: 'generic_os',
          sample: async () => {
            const totalBytes = os.totalmem();
            const freeBytes = os.freemem();
            const usedRatio = totalBytes > 0 ? (totalBytes - freeBytes) / totalBytes : 0;
            return {
              pressureLevel:
                usedRatio >= 0.92 ? 'critical' : usedRatio >= 0.82 ? 'warn' : 'normal',
              timestamp: new Date().toISOString(),
              memoryUsedRatio: Number(usedRatio.toFixed(4)),
              freeBytes,
              totalBytes,
            };
          },
        },
  };
}
