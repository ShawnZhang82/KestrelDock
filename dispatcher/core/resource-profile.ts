import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type {
  NodeDeviceInfo,
  NodeResourceProfile,
  NodeStorageCapacity,
} from './types.js';

export const NODE_RESOURCE_PROFILE_SCHEMA_VERSION = 1;
export const NODE_RESOURCE_PROFILE_FRESHNESS_TTL_MS = 30_000;

export interface SchedulerResourceCounters {
  activeModel: number;
  activeTool: number;
  queuedTotal: number;
  queuedModel: number;
  queuedTool: number;
  effectiveModelLimit: number;
  activeToolLimit: number;
  maxQueueSize: number;
}

export interface NodeResourceProfileSystem {
  platform: NodeJS.Platform;
  arch: string;
  release: string;
  hostname: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  availableMemoryBytes?: number | null;
  loadAverage: number[] | null;
  cpuUtilizationPercent?: number | null;
}

interface CpuTickSnapshot {
  idle: number;
  total: number;
}

let lastCpuTickSnapshot: CpuTickSnapshot | null = null;

export function aggregateCpuTicks(cpus: readonly os.CpuInfo[]): CpuTickSnapshot | null {
  if (!Array.isArray(cpus) || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    if (!t) continue;
    const sum = t.user + t.nice + t.sys + t.idle + t.irq;
    if (!Number.isFinite(sum) || sum < 0) continue;
    idle += t.idle;
    total += sum;
  }
  return total > 0 ? { idle, total } : null;
}

/**
 * Non-blocking CPU utilization percentage derived from `os.cpus()` tick deltas.
 * Works across Windows, Linux, and macOS in <1ms without spawning subprocesses.
 */
export function computeCpuUtilizationPercent(
  current: CpuTickSnapshot | null,
  previous: CpuTickSnapshot | null,
): number | null {
  if (!current) return null;
  if (previous) {
    const deltaTotal = current.total - previous.total;
    const deltaIdle = current.idle - previous.idle;
    if (deltaTotal > 0 && deltaIdle >= 0) {
      const busy = Math.max(0, Math.min(deltaTotal, deltaTotal - deltaIdle));
      return Math.round((busy / deltaTotal) * 1000) / 10;
    }
  }
  const busy = Math.max(0, Math.min(current.total, current.total - current.idle));
  return Math.round((busy / current.total) * 1000) / 10;
}

function sampleCpuUtilizationPercent(): number | null {
  try {
    const current = aggregateCpuTicks(os.cpus());
    if (!current) return null;
    const pct = computeCpuUtilizationPercent(current, lastCpuTickSnapshot);
    lastCpuTickSnapshot = current;
    return pct;
  } catch {
    return null;
  }
}

export interface NodeResourceProfileInput {
  device: NodeDeviceInfo;
  scheduler: SchedulerResourceCounters;
  storageCapacity: NodeStorageCapacity | null;
  backendReady: boolean;
  sampledAt?: number;
  system?: NodeResourceProfileSystem;
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function sanitizeCounter(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Parses macOS `vm_stat` output to compute reclaimable + free memory bytes.
 * macOS `os.freemem()` excludes inactive/speculative/purgeable pages and
 * routinely reports 98-99% used on idle Apple Silicon machines.
 */
export function parseMacOsVmStatAvailableBytes(stdout: string): number | null {
  const pageSizeMatch = stdout.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number.parseInt(pageSizeMatch[1]!, 10) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const readPages = (label: string): number => {
    const m = stdout.match(new RegExp(`${label}:\\s+(\\d+)\\.?`, 'i'));
    return m ? Number.parseInt(m[1]!, 10) : 0;
  };

  const freePages = readPages('Pages free');
  const inactivePages = readPages('Pages inactive');
  const speculativePages = readPages('Pages speculative');
  const purgeablePages = readPages('Pages purgeable');
  const totalAvailablePages = freePages + inactivePages + speculativePages + purgeablePages;
  if (totalAvailablePages <= 0) return null;
  return totalAvailablePages * pageSize;
}

function readAvailableMemoryBytes(platform: NodeJS.Platform, fallbackFreeBytes: number): number {
  if (platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (match) {
        const kb = Number.parseInt(match[1]!, 10);
        if (Number.isFinite(kb) && kb >= 0) return kb * 1024;
      }
    } catch {
      // fall through to os.freemem()
    }
  } else if (platform === 'darwin') {
    try {
      const stdout = execFileSync('vm_stat', [], { timeout: 1000, encoding: 'utf8' });
      const parsed = parseMacOsVmStatAvailableBytes(stdout);
      if (parsed !== null) return parsed;
    } catch {
      // fall through to os.freemem()
    }
  }
  return fallbackFreeBytes;
}

function readSystem(): NodeResourceProfileSystem {
  const platform = process.platform;
  const freeMemoryBytes = os.freemem();
  return {
    platform,
    arch: process.arch,
    release: os.release(),
    hostname: os.hostname(),
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes,
    availableMemoryBytes: readAvailableMemoryBytes(platform, freeMemoryBytes),
    // Windows reports [0, 0, 0], which is not a meaningful load average.
    loadAverage: platform === 'win32' ? null : os.loadavg(),
    cpuUtilizationPercent: sampleCpuUtilizationPercent(),
  };
}

/**
 * Builds a normalized, versioned profile from measured OS, filesystem,
 * hardware identity and scheduler data. Unsupported GPU runtime values stay
 * null; CPU load average is not presented as CPU utilization.
 */
export function buildNodeResourceProfile(
  input: NodeResourceProfileInput,
): NodeResourceProfile {
  const system = input.system ?? readSystem();
  const sampledAt = input.sampledAt ?? Date.now();
  const totalMemoryBytes = finitePositive(system.totalMemoryBytes)
    ? Math.round(system.totalMemoryBytes) : null;
  const freeMemoryBytes = totalMemoryBytes !== null
    && finiteNonNegative(system.freeMemoryBytes)
    ? Math.min(totalMemoryBytes, Math.round(system.freeMemoryBytes)) : null;
  const rawAvailable = system.availableMemoryBytes !== undefined && system.availableMemoryBytes !== null
    ? system.availableMemoryBytes
    : system.freeMemoryBytes;
  const availableMemoryBytes = totalMemoryBytes !== null
    && finiteNonNegative(rawAvailable)
    ? Math.min(totalMemoryBytes, Math.round(rawAvailable)) : null;
  const usedMemoryBytes = totalMemoryBytes !== null && availableMemoryBytes !== null
    ? totalMemoryBytes - availableMemoryBytes : null;
  const usedMemoryPercent = totalMemoryBytes !== null && usedMemoryBytes !== null
    ? Math.round((usedMemoryBytes / totalMemoryBytes) * 1000) / 10 : null;

  const loadAverage = system.platform === 'win32' || !Array.isArray(system.loadAverage)
    ? null : system.loadAverage;
  const load1 = loadAverage && finiteNonNegative(loadAverage[0] ?? Number.NaN)
    ? loadAverage[0]! : null;
  const load5 = loadAverage && finiteNonNegative(loadAverage[1] ?? Number.NaN)
    ? loadAverage[1]! : null;
  const load15 = loadAverage && finiteNonNegative(loadAverage[2] ?? Number.NaN)
    ? loadAverage[2]! : null;
  const logicalCores = finitePositive(input.device.cpu_cores)
    ? Math.floor(input.device.cpu_cores) : null;
  const cpuUtilizationPercent =
    typeof system.cpuUtilizationPercent === 'number' &&
    Number.isFinite(system.cpuUtilizationPercent) &&
    system.cpuUtilizationPercent >= 0 &&
    system.cpuUtilizationPercent <= 100
      ? Math.round(system.cpuUtilizationPercent * 10) / 10
      : null;

  const gpuHint = input.device.gpu_hint?.trim() || null;
  const normalizedGpuHint = gpuHint?.toLowerCase() ?? '';
  const gpuState: NodeResourceProfile['gpu']['state'] = !gpuHint
    ? 'unknown'
    : normalizedGpuHint === 'none' || normalizedGpuHint === 'cpu-only'
      || normalizedGpuHint === 'cpu / generic' ? 'not_detected' : 'detected';

  const disk = input.storageCapacity?.state === 'ok'
    && finitePositive(input.storageCapacity.total_bytes ?? Number.NaN)
    && finiteNonNegative(input.storageCapacity.available_bytes ?? Number.NaN)
    && finiteNonNegative(input.storageCapacity.used_percent ?? Number.NaN)
    ? input.storageCapacity : null;

  const confidence: NodeResourceProfile['confidence'] = {
    platform: system.platform && system.arch ? 'measured' : 'partial',
    cpu: input.device.cpu_model && logicalCores !== null && (load1 !== null || cpuUtilizationPercent !== null)
      ? 'measured' : 'partial',
    memory: totalMemoryBytes !== null && freeMemoryBytes !== null
      ? 'measured' : 'unavailable',
    disk: disk ? 'measured' : 'unavailable',
    // Device detection is available, but VRAM/utilization require backend-
    // specific integrations that are not currently implemented.
    gpu: 'partial',
    workers: 'measured',
  };
  const state = Object.values(confidence).every((quality) => quality === 'measured')
    ? 'ok' : 'partial';

  const counters = input.scheduler;
  return {
    schema_version: NODE_RESOURCE_PROFILE_SCHEMA_VERSION,
    state,
    sampled_at: new Date(sampledAt).toISOString(),
    freshness_ttl_ms: NODE_RESOURCE_PROFILE_FRESHNESS_TTL_MS,
    platform: {
      os: String(system.platform),
      release: system.release || input.device.os_release || '',
      architecture: system.arch || input.device.arch || '',
      hostname: system.hostname || input.device.hostname || '',
    },
    cpu: {
      model: input.device.cpu_model || null,
      logical_cores: logicalCores,
      load_average_1m: load1,
      load_average_5m: load5,
      load_average_15m: load15,
      load_average_1m_per_core: load1 !== null && logicalCores !== null
        ? Math.round((load1 / logicalCores) * 1000) / 1000 : null,
      ...(cpuUtilizationPercent !== null ? { utilization_percent: cpuUtilizationPercent } : {}),
    },
    memory: {
      total_bytes: totalMemoryBytes,
      free_bytes: freeMemoryBytes,
      available_bytes: availableMemoryBytes,
      used_bytes: usedMemoryBytes,
      used_percent: usedMemoryPercent,
    },
    disk,
    gpu: {
      state: gpuState,
      hint: gpuHint,
      backend_ready: input.backendReady,
      runtime_metrics_state: 'unavailable',
      vram_total_bytes: null,
      vram_free_bytes: null,
      utilization_percent: null,
    },
    workers: {
      active_model: sanitizeCounter(counters.activeModel),
      active_tool: sanitizeCounter(counters.activeTool),
      queued_total: sanitizeCounter(counters.queuedTotal),
      queued_model: sanitizeCounter(counters.queuedModel),
      queued_tool: sanitizeCounter(counters.queuedTool),
      model_limit: sanitizeCounter(counters.effectiveModelLimit),
      tool_limit: sanitizeCounter(counters.activeToolLimit),
      queue_limit: sanitizeCounter(counters.maxQueueSize),
    },
    confidence,
  };
}

export function collectNodeResourceProfile(input: Omit<NodeResourceProfileInput, 'system'>): NodeResourceProfile {
  return buildNodeResourceProfile(input);
}
