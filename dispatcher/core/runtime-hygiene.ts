/**
 * P19 Track A — Runtime hygiene & process memory observability.
 *
 * Automates safe cleanup of stale KestrelDock sandbox temporary directories and
 * orphaned workspace worktrees without ever touching active runs, pending-approval
 * worktrees, symlinks, or unrelated directories in os.tmpdir().
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_TMP_PREFIXES = Object.freeze([
  'kestreldock-sandbox-',
  'kdk-sandbox-',
  'kestreldock-worktree-',
] as const);

export const DEFAULT_SANDBOX_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

export interface ProcessMemorySnapshot {
  pid: number;
  uptime_seconds: number;
  rss_bytes: number;
  heap_total_bytes: number;
  heap_used_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  sampled_at: string;
}

export interface HygieneEntryRecord {
  location: 'tmpdir' | 'workspaces_dir';
  name: string;
  action: 'removed' | 'would_remove' | 'skipped_active' | 'skipped_fresh' | 'skipped_symlink' | 'error';
  sizeBytes: number;
  ageMs: number;
  reason?: string;
}

export interface SandboxHygieneReport {
  scannedAt: string;
  dryRun: boolean;
  maxAgeMs: number;
  scannedCount: number;
  removedCount: number;
  freedBytes: number;
  skippedActiveCount: number;
  skippedFreshCount: number;
  entries: HygieneEntryRecord[];
  warnings: string[];
}

export function captureProcessMemorySnapshot(nowIso = new Date().toISOString()): ProcessMemorySnapshot {
  const mem = process.memoryUsage();
  return {
    pid: process.pid,
    uptime_seconds: Math.max(0, Math.floor(process.uptime())),
    rss_bytes: mem.rss,
    heap_total_bytes: mem.heapTotal,
    heap_used_bytes: mem.heapUsed,
    external_bytes: mem.external,
    array_buffers_bytes: mem.arrayBuffers,
    sampled_at: nowIso,
  };
}

async function computeDirSizeBytes(targetPath: string, depth = 0): Promise<number> {
  if (depth > 8) return 0;
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) return 0;
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    const children = await fs.readdir(targetPath);
    let total = 0;
    for (const child of children) {
      total += await computeDirSizeBytes(path.join(targetPath, child), depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

function matchesAnyActiveRun(name: string, activeRunIds: ReadonlySet<string>): boolean {
  for (const runId of activeRunIds) {
    if (runId && name.includes(runId)) return true;
  }
  return false;
}

export async function cleanupStaleSandboxTempDirs(options: {
  workspacesDir?: string;
  tmpDir?: string;
  maxAgeMs?: number;
  activeRunIds?: ReadonlySet<string>;
  dryRun?: boolean;
  nowMs?: number;
} = {}): Promise<SandboxHygieneReport> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_SANDBOX_MAX_AGE_MS);
  const dryRun = options.dryRun === true;
  const activeRunIds = options.activeRunIds ?? new Set<string>();
  const tmpDir = options.tmpDir ?? os.tmpdir();

  const entries: HygieneEntryRecord[] = [];
  const warnings: string[] = [];
  let scannedCount = 0;
  let removedCount = 0;
  let freedBytes = 0;
  let skippedActiveCount = 0;
  let skippedFreshCount = 0;

  const processCandidate = async (
    location: 'tmpdir' | 'workspaces_dir',
    parentDir: string,
    name: string,
  ): Promise<void> => {
    const fullPath = path.join(parentDir, name);
    scannedCount += 1;
    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch (err) {
      warnings.push(`lstat failed for ${name}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (stat.isSymbolicLink()) {
      entries.push({
        location,
        name,
        action: 'skipped_symlink',
        sizeBytes: 0,
        ageMs: Math.max(0, nowMs - stat.mtimeMs),
        reason: 'Refusing to delete symlink during hygiene pass',
      });
      return;
    }

    const ageMs = Math.max(0, nowMs - stat.mtimeMs);
    if (matchesAnyActiveRun(name, activeRunIds)) {
      skippedActiveCount += 1;
      entries.push({
        location,
        name,
        action: 'skipped_active',
        sizeBytes: 0,
        ageMs,
        reason: 'Associated with an active or pending-approval run',
      });
      return;
    }
    if (ageMs < maxAgeMs) {
      skippedFreshCount += 1;
      entries.push({
        location,
        name,
        action: 'skipped_fresh',
        sizeBytes: 0,
        ageMs,
        reason: `Newer than maxAgeMs (${maxAgeMs})`,
      });
      return;
    }

    const sizeBytes = await computeDirSizeBytes(fullPath);
    if (dryRun) {
      removedCount += 1;
      freedBytes += sizeBytes;
      entries.push({
        location,
        name,
        action: 'would_remove',
        sizeBytes,
        ageMs,
      });
      return;
    }

    try {
      await fs.rm(fullPath, { recursive: true, force: true });
      removedCount += 1;
      freedBytes += sizeBytes;
      entries.push({
        location,
        name,
        action: 'removed',
        sizeBytes,
        ageMs,
      });
    } catch (err) {
      entries.push({
        location,
        name,
        action: 'error',
        sizeBytes: 0,
        ageMs,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // 1. Scan tmpDir strictly for KestrelDock sandbox prefixes
  try {
    const tmpItems = await fs.readdir(tmpDir);
    for (const name of tmpItems) {
      if (!SANDBOX_TMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      await processCandidate('tmpdir', tmpDir, name);
    }
  } catch (err) {
    warnings.push(`Unable to scan tmpDir: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Scan workspacesDir for orphaned worktrees/snapshots
  if (options.workspacesDir) {
    try {
      const wsItems = await fs.readdir(options.workspacesDir);
      for (const name of wsItems) {
        await processCandidate('workspaces_dir', options.workspacesDir, name);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        warnings.push(`Unable to scan workspacesDir: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    scannedAt: new Date(nowMs).toISOString(),
    dryRun,
    maxAgeMs,
    scannedCount,
    removedCount,
    freedBytes,
    skippedActiveCount,
    skippedFreshCount,
    entries,
    warnings,
  };
}
