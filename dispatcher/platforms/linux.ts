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
import { assertCanonicalBrokerSocket } from './linux-inference-broker.js';
import { canonicalizeSandboxPaths } from './sandbox-paths.js';

const execFileAsync = promisify(execFile);

export const LINUX_INFERENCE_BROKER_MOUNT_PATH = '/tmp/.kdk-broker/inference.sock';
export const LINUX_MCP_BRIDGE_MOUNT_PATH = '/tmp/.kdk-broker/mcp-bridge.sock';
export const LINUX_INFERENCE_BRIDGE_MOUNT_PATH = '/tmp/.kdk-broker/inference-bridge.sock';

export interface LinuxBwrapDiagnostics {
  available: boolean;
  reasonCode: 'ok' | 'unsupported_os' | 'bwrap_missing' | 'apparmor_userns_restricted' | 'probe_failed';
  detail: string;
  remediation?: string;
}

function hasDeclaredLoopbackPort(options: SandboxWrapOptions): boolean {
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 65535;
  if (valid(options.allowLoopbackPort)) return true;
  return Array.isArray(options.allowLoopbackPorts) && options.allowLoopbackPorts.some(valid);
}

export function buildBwrapArgs(
  command: string,
  args: string[],
  options: SandboxWrapOptions,
): string[] {
  const { workdir, runDir } = canonicalizeSandboxPaths(options.workdir, options.runDir);
  const writableWorkdir =
    options.profile === 'worktree_rw_no_net' ||
    options.profile === 'workspace_test_no_net';
  const brokerSocket =
    options.profile === 'readonly_local_only' &&
    typeof options.inferenceBrokerSocketPath === 'string' &&
    options.inferenceBrokerSocketPath.trim().length > 0
      ? assertCanonicalBrokerSocket(options.inferenceBrokerSocketPath)
      : null;
  const mcpBridgeSocket =
    typeof options.mcpBridgeSocketPath === 'string' &&
    options.mcpBridgeSocketPath.trim().length > 0
      ? assertCanonicalBrokerSocket(options.mcpBridgeSocketPath)
      : null;
  const inferenceBridgeSocket =
    typeof options.inferenceBridgeSocketPath === 'string' &&
    options.inferenceBridgeSocketPath.trim().length > 0
      ? assertCanonicalBrokerSocket(options.inferenceBridgeSocketPath)
      : null;
  // Keep full network-namespace isolation (--unshare-net) for test/post-pipeline runs,
  // for readonly_local_only when backed by the constrained Unix-socket inference broker,
  // AND for worktree_rw_no_net when bridged via UDS sockets (no raw host loopback ports needed).
  // Permit host loopback only when a writable local model worker explicitly declares loopback port(s).
  const needsLocalInferenceLoopback =
    options.profile === 'worktree_rw_no_net' && hasDeclaredLoopbackPort(options);
  const noNetwork =
    (writableWorkdir && !needsLocalInferenceLoopback) || brokerSocket !== null;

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

  const brokerDirNeeded = Boolean(brokerSocket || mcpBridgeSocket || inferenceBridgeSocket);
  if (brokerDirNeeded) {
    bwrapArgs.push('--dir', path.posix.dirname(LINUX_INFERENCE_BROKER_MOUNT_PATH));
  }
  if (brokerSocket) {
    bwrapArgs.push('--bind', brokerSocket, LINUX_INFERENCE_BROKER_MOUNT_PATH);
  }
  if (mcpBridgeSocket) {
    bwrapArgs.push('--bind', mcpBridgeSocket, LINUX_MCP_BRIDGE_MOUNT_PATH);
  }
  if (inferenceBridgeSocket) {
    bwrapArgs.push('--bind', inferenceBridgeSocket, LINUX_INFERENCE_BRIDGE_MOUNT_PATH);
  }

  if (writableWorkdir) {
    bwrapArgs.push('--bind', workdir, workdir);
  } else {
    bwrapArgs.push('--ro-bind', workdir, workdir);
  }

  bwrapArgs.push('--chdir', workdir, '--', command, ...args);
  return bwrapArgs;
}

export async function diagnoseLinuxBwrapAvailability(
  bwrapBin = 'bwrap',
): Promise<LinuxBwrapDiagnostics> {
  if (process.platform !== 'linux') {
    return {
      available: false,
      reasonCode: 'unsupported_os',
      detail: `Linux bubblewrap requires linux, current platform is ${process.platform}`,
    };
  }
  try {
    await execFileAsync(
      bwrapBin,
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
    return { available: true, reasonCode: 'ok', detail: 'Bubblewrap user/mount/pid/net namespaces verified' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    const stderr = (e.stderr ?? e.message ?? '').trim();
    if (e.code === 'ENOENT') {
      return {
        available: false,
        reasonCode: 'bwrap_missing',
        detail: `Bubblewrap binary '${bwrapBin}' was not found on PATH`,
        remediation: 'Install bubblewrap (e.g. sudo apt-get install -y bubblewrap)',
      };
    }
    if (/uid map|RTM_NEWADDR|Operation not permitted|Permission denied/i.test(stderr)) {
      return {
        available: false,
        reasonCode: 'apparmor_userns_restricted',
        detail: stderr || 'Unprivileged user namespaces blocked by host AppArmor policy',
        remediation: 'Run scripts/linux/setup-bwrap-apparmor.sh --apply to install the narrowly scoped /etc/apparmor.d/bwrap profile without running KDK as root',
      };
    }
    return {
      available: false,
      reasonCode: 'probe_failed',
      detail: stderr || 'Bubblewrap namespace probe failed',
    };
  }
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
    const diag = await diagnoseLinuxBwrapAvailability(this.bwrapBin);
    return diag.available;
  }

  public async wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand> {
    const diag = await diagnoseLinuxBwrapAvailability(this.bwrapBin);
    if (!diag.available) {
      throw new Error(
        `Linux bubblewrap ('${this.bwrapBin}') is unavailable (${diag.reasonCode}): refusing to silently downgrade sandbox${diag.remediation ? `. Remediation: ${diag.remediation}` : ''}`,
      );
    }

    // buildBwrapArgs mounts a fresh tmpfs at /tmp for each worker. Use that
    // namespace-local directory instead of the host ~/.kestreldock/runs tree.
    const sandboxTmp = '/tmp';
    const hasBroker =
      options.profile === 'readonly_local_only' &&
      typeof options.inferenceBrokerSocketPath === 'string' &&
      options.inferenceBrokerSocketPath.trim().length > 0;
    const hasMcpBridgeSocket =
      typeof options.mcpBridgeSocketPath === 'string' &&
      options.mcpBridgeSocketPath.trim().length > 0;
    const hasInferenceBridgeSocket =
      typeof options.inferenceBridgeSocketPath === 'string' &&
      options.inferenceBridgeSocketPath.trim().length > 0;
    const hasAnyUdsBridge = hasBroker || hasMcpBridgeSocket || hasInferenceBridgeSocket;

    return {
      command: this.bwrapBin,
      args: buildBwrapArgs(command, args, options),
      env: sanitizeWorkerEnv({
        ...options.env,
        TMPDIR: sandboxTmp,
        TMP: sandboxTmp,
        TEMP: sandboxTmp,
        ...(hasBroker ? { KDK_INFERENCE_BROKER_SOCKET: LINUX_INFERENCE_BROKER_MOUNT_PATH } : {}),
        ...(hasMcpBridgeSocket ? { KDK_MCP_BRIDGE_SOCKET: LINUX_MCP_BRIDGE_MOUNT_PATH } : {}),
        ...(hasInferenceBridgeSocket ? { KDK_INFERENCE_BRIDGE_SOCKET: LINUX_INFERENCE_BRIDGE_MOUNT_PATH } : {}),
      }),
      sandboxed: true,
      // Explicitly report actual network isolation mode:
      // - worktree/test without loopback port (+ optional UDS bridges): full --unshare-net
      // - readonly_local_only with mounted inference broker: full --unshare-net + Unix-socket broker
      // - readonly_local_only without broker: honestly reports host networking
      sandboxType: `${
        options.profile === 'worktree_rw_no_net' || options.profile === 'workspace_test_no_net'
          ? (options.profile === 'worktree_rw_no_net' && hasDeclaredLoopbackPort(options)
              ? 'linux_bwrap_loopback_local_backend'
              : hasAnyUdsBridge
                ? 'linux_bwrap_network_none_broker'
                : 'linux_bwrap_network_none')
          : hasBroker
            ? 'linux_bwrap_network_none_broker'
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
          const staging = path.join(prepared.workdir, `.${depDir}.staging-${process.pid}-${Date.now()}`);
          try {
            await execFileAsync('cp', ['--reflink=auto', '-R', src, staging], {
              timeout: 120_000,
            });
            await fsp.rename(staging, dest);
          } catch {
            // Clean partial staging so worktree never receives half-copied dependencies
            await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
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
