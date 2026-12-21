import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { NodeDeviceInfo } from './types.js';

export interface DeviceProbeInput {
  hostname?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  osRelease?: string;
  cpuModel?: string;
  cpuCores?: number;
  totalMemBytes?: number;
  machineId?: string;
  macAddresses?: string[];
  hasNvidiaGpu?: boolean;
}

/**
 * Sanitizes any candidate string into a valid federation node ID matching
 * `/^[a-z][a-z0-9_-]{0,47}$/` and avoiding reserved names (`local`, `auto`).
 */
export function sanitizeNodeId(raw: string): string {
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    cleaned = `n-${cleaned || 'kdk'}`.slice(0, 48);
  }
  if (cleaned === 'local' || cleaned === 'auto') {
    cleaned = `node-${cleaned}`;
  }
  return cleaned;
}

function readStableMachineId(platform: NodeJS.Platform): string {
  try {
    if (platform === 'linux') {
      for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fs.existsSync(candidate)) {
          const val = fs.readFileSync(candidate, 'utf8').trim();
          if (val) return val;
        }
      }
    } else if (platform === 'darwin') {
      const out = execFileSync(
        'ioreg',
        ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m?.[1]) return m[1].trim();
    } else if (platform === 'win32') {
      const out = execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out);
      if (m?.[1]) return m[1].trim();
    }
  } catch {
    // Fall back to hardware + MAC fingerprint below
  }
  return '';
}

function collectNonInternalMacs(): string[] {
  try {
    const ifaces = os.networkInterfaces();
    const macs = new Set<string>();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (
          !entry.internal &&
          entry.mac &&
          entry.mac !== '00:00:00:00:00:00'
        ) {
          macs.add(entry.mac.toLowerCase());
        }
      }
    }
    return Array.from(macs).sort();
  } catch {
    return [];
  }
}

function detectHasNvidiaGpu(platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return false;
  try {
    if (fs.existsSync('/dev/nvidia0') || fs.existsSync('/proc/driver/nvidia/version')) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function detectDeviceProfile(input: {
  platform?: NodeJS.Platform;
  arch?: string;
  hasNvidiaGpu?: boolean;
} = {}): string {
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const hasNvidia = input.hasNvidiaGpu ?? detectHasNvidiaGpu(platform);

  if (platform === 'darwin' && arch === 'arm64') {
    return 'mac-m5max-128g-omlx';
  }
  if (platform === 'linux' && hasNvidia) {
    return 'linux-nvidia-vllm';
  }
  if (platform === 'win32') {
    return 'windows-generic';
  }
  return 'cross-platform-llamacpp';
}

function computeGpuHint(
  platform: NodeJS.Platform,
  arch: string,
  hasNvidiaGpu: boolean,
  memoryTotalGb: number,
): string {
  if (platform === 'darwin' && arch === 'arm64') {
    return `Apple Silicon (${memoryTotalGb} GB unified memory)`;
  }
  if (hasNvidiaGpu) {
    return 'NVIDIA CUDA GPU';
  }
  return 'CPU / generic';
}

let cachedDefaultDeviceInfo: NodeDeviceInfo | null = null;

/**
 * Collects stable, device-specific hardware and OS metadata for the current machine.
 * Uses a deterministic 8-character SHA-256 fingerprint derived from the host's machine ID
 * and hardware attributes so different machines always produce distinct identities even
 * when sharing generic hostnames (e.g. `ubuntu`, `localhost`, `MacBook-Pro`).
 */
export function detectDeviceInfo(overrides?: DeviceProbeInput): NodeDeviceInfo {
  if (!overrides && cachedDefaultDeviceInfo) {
    return { ...cachedDefaultDeviceInfo };
  }

  const platform = overrides?.platform ?? process.platform;
  const arch = overrides?.arch ?? process.arch;
  const hostname = (overrides?.hostname ?? os.hostname()).trim() || 'kdk-host';
  const osRelease = overrides?.osRelease ?? os.release();
  const cpus = os.cpus();
  const cpuModel =
    (overrides?.cpuModel ?? cpus[0]?.model ?? `${platform}-${arch}`).trim() ||
    `${platform}-${arch}`;
  const cpuCores = overrides?.cpuCores ?? Math.max(cpus.length, 1);
  const totalMemBytes = overrides?.totalMemBytes ?? os.totalmem();
  const memoryTotalGb = Math.max(1, Math.round(totalMemBytes / (1024 * 1024 * 1024)));
  const hasNvidiaGpu = overrides?.hasNvidiaGpu ?? detectHasNvidiaGpu(platform);
  const machineId = overrides?.machineId ?? readStableMachineId(platform);
  const macs = overrides?.macAddresses ?? collectNonInternalMacs();

  const fingerprintSeed = machineId
    ? `mid:${machineId}|${platform}|${arch}`
    : `hw:${hostname}|${platform}|${arch}|${cpuModel}|${totalMemBytes}|${macs.join(',')}`;
  const deviceFingerprint = createHash('sha256')
    .update(fingerprintSeed, 'utf8')
    .digest('hex')
    .slice(0, 8);

  const detectedProfile = detectDeviceProfile({ platform, arch, hasNvidiaGpu });
  const info: NodeDeviceInfo = {
    hostname,
    platform,
    arch,
    os_release: osRelease,
    cpu_model: cpuModel,
    cpu_cores: cpuCores,
    memory_total_gb: memoryTotalGb,
    gpu_hint: computeGpuHint(platform, arch, hasNvidiaGpu, memoryTotalGb),
    device_fingerprint: deviceFingerprint,
    detected_profile: detectedProfile,
  };

  if (!overrides) {
    cachedDefaultDeviceInfo = info;
  }
  return { ...info };
}

/**
 * Generates a unique, human-readable default node ID bound to the current machine:
 * `<sanitized-hostname>-<6-char-device-fingerprint>` (unless `KESTRELDOCK_NODE_ID` is explicitly set).
 */
export function buildDefaultNodeId(overrides?: DeviceProbeInput): string {
  if (!overrides) {
    const envNodeId = process.env['KESTRELDOCK_NODE_ID']?.trim();
    if (envNodeId) return sanitizeNodeId(envNodeId);
  }
  const info = detectDeviceInfo(overrides);
  const hostSlug = info.hostname
    .replace(/\.local$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const shortFp = info.device_fingerprint.slice(0, 6);
  const candidate = hostSlug ? `${hostSlug}-${shortFp}` : `node-${shortFp}`;
  return sanitizeNodeId(candidate);
}
