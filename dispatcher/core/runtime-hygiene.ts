/**
 * P19 Track A — Runtime hygiene & process memory observability.
 *
 * Automates safe cleanup of stale KestrelDock sandbox temporary directories and
 * orphaned workspace worktrees without ever touching active runs, pending-approval
 * worktrees, symlinks, or unrelated directories in os.tmpdir().
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_TMP_PREFIXES = Object.freeze([
  'kestreldock-sandbox-',
  'kdk-sandbox-',
  'kestreldock-worktree-',
] as const);

export const DEFAULT_SANDBOX_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

/** Exact name reserved for sandbox-hygiene quarantine roots; never a candidate. */
export const HYGIENE_QUARANTINE_DIR_NAME = 'kestreldock-hygiene-quarantine';

/** Hard floor (24h) for quarantine plan/apply age thresholds. */
export const QUARANTINE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const DEFAULT_QUARANTINE_MAX_ITEMS = 30;
const DEFAULT_QUARANTINE_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

interface ScannedSandboxEntry {
  location: 'tmpdir' | 'workspaces_dir';
  parentDir: string;
  name: string;
  fullPath: string;
}

function pathContainsDir(container: string, target: string): boolean {
  return target === container || target.startsWith(container + path.sep);
}

/**
 * Enumerates candidate entries for hygiene passes. tmpDir entries must carry a
 * KestrelDock sandbox prefix; workspacesDir entries are all considered. The
 * reserved quarantine-root name is never enumerated. lstat/filtering rules stay
 * with each caller so legacy and quarantine paths can apply their own policy.
 */
async function listSandboxCandidateEntries(
  tmpDir: string,
  workspacesDir: string | undefined,
): Promise<{ entries: ScannedSandboxEntry[]; warnings: string[] }> {
  const entries: ScannedSandboxEntry[] = [];
  const warnings: string[] = [];

  const consider = (location: 'tmpdir' | 'workspaces_dir', parentDir: string, name: string): void => {
    if (name === HYGIENE_QUARANTINE_DIR_NAME) return;
    entries.push({ location, parentDir, name, fullPath: path.join(parentDir, name) });
  };

  // 1. Scan tmpDir strictly for KestrelDock sandbox prefixes
  try {
    const tmpItems = await fs.readdir(tmpDir);
    for (const name of tmpItems) {
      if (!SANDBOX_TMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      consider('tmpdir', tmpDir, name);
    }
  } catch (err) {
    warnings.push(`Unable to scan tmpDir: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Scan workspacesDir for orphaned worktrees/snapshots
  if (workspacesDir) {
    try {
      const wsItems = await fs.readdir(workspacesDir);
      for (const name of wsItems) {
        consider('workspaces_dir', workspacesDir, name);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        warnings.push(`Unable to scan workspacesDir: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { entries, warnings };
}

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

  const { entries: scannedEntries, warnings } = await listSandboxCandidateEntries(tmpDir, options.workspacesDir);
  for (const entry of scannedEntries) {
    await processCandidate(entry.location, entry.parentDir, entry.name);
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


// ---------------------------------------------------------------------------
// P44: Quarantine-first bounded sandbox hygiene.
// Plan selects stale sandbox/workspace candidates; apply moves them (rename, never
// copy+delete) into a quarantine job dir with a manifest; restore moves them back.
// ---------------------------------------------------------------------------

export interface SandboxQuarantineCandidate {
  location: 'tmpdir' | 'workspaces_dir';
  name: string;
  fullPath: string;
  sizeBytes: number;
  ageMs: number;
}

export interface SandboxQuarantinePlan {
  temp_items: number;
  temp_bytes: number;
  candidates: SandboxQuarantineCandidate[];
  remaining_eligible_count: number;
  remaining_eligible_bytes: number;
}

export interface SandboxQuarantineApplyResult {
  jobDir: string;
  manifestPath: string;
  movedCount: number;
  movedBytes: number;
  skippedNames: string[];
  warnings: string[];
}

export interface SandboxQuarantineRestoreFailure {
  name: string;
  error: string;
}

function isSafeCandidateName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    path.basename(name) === name &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    name !== HYGIENE_QUARANTINE_DIR_NAME
  );
}

export async function planSandboxQuarantineCleanup(
  deps: { tmpDir: string; workspacesDir: string; activeRunIds: ReadonlySet<string> },
  options: { maxAgeMs: number; maxItems?: number; maxBytes?: number; nowMs?: number },
): Promise<SandboxQuarantinePlan> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = Math.max(QUARANTINE_MIN_AGE_MS, options.maxAgeMs);
  const maxItems = Math.max(1, Math.floor(options.maxItems ?? DEFAULT_QUARANTINE_MAX_ITEMS));
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_QUARANTINE_MAX_BYTES));

  const eligible: SandboxQuarantineCandidate[] = [];
  const { entries } = await listSandboxCandidateEntries(deps.tmpDir, deps.workspacesDir);
  for (const entry of entries) {
    let stat;
    try {
      stat = await fs.lstat(entry.fullPath);
    } catch {
      continue; // vanished between scan and stat
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (matchesAnyActiveRun(entry.name, deps.activeRunIds)) continue;
    const ageMs = Math.max(0, nowMs - stat.mtimeMs);
    if (ageMs < maxAgeMs) continue;
    const sizeBytes = await computeDirSizeBytes(entry.fullPath);
    eligible.push({ location: entry.location, name: entry.name, fullPath: entry.fullPath, sizeBytes, ageMs });
  }

  eligible.sort((a, b) => {
    if (b.ageMs !== a.ageMs) return b.ageMs - a.ageMs;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const candidates: SandboxQuarantineCandidate[] = [];
  let tempBytes = 0;
  for (const candidate of eligible) {
    if (candidates.length >= maxItems) break;
    if (tempBytes + candidate.sizeBytes > maxBytes) break;
    candidates.push(candidate);
    tempBytes += candidate.sizeBytes;
  }
  const remaining = eligible.slice(candidates.length);
  return {
    temp_items: candidates.length,
    temp_bytes: tempBytes,
    candidates,
    remaining_eligible_count: remaining.length,
    remaining_eligible_bytes: remaining.reduce((total, c) => total + c.sizeBytes, 0),
  };
}

export async function applySandboxQuarantineCleanup(
  deps: { tmpDir: string; workspacesDir: string; activeRunIds: ReadonlySet<string> },
  options: {
    candidates: Array<{ location: 'tmpdir' | 'workspaces_dir'; name: string }>;
    quarantineRootDir: string;
    minAgeMs: number;
    nowMs?: number;
  },
): Promise<SandboxQuarantineApplyResult> {
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = Math.max(QUARANTINE_MIN_AGE_MS, options.minAgeMs);
  const quarantineRootResolved = path.resolve(options.quarantineRootDir);
  const jobId = `job-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
  const jobDir = path.join(quarantineRootResolved, jobId);

  await fs.mkdir(quarantineRootResolved, { recursive: true, mode: 0o700 });
  await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });

  const skippedNames: string[] = [];
  const warnings: string[] = [];
  const manifestEntries: Array<{
    originalPath: string;
    quarantinePath: string;
    sizeBytes: number;
    ageMs: number;
    movedAt: number;
  }> = [];
  let movedCount = 0;
  let movedBytes = 0;

  for (let i = 0; i < options.candidates.length; i += 1) {
    const candidate = options.candidates[i];
    const name = candidate?.name;
    if (
      candidate == null ||
      (candidate.location !== 'tmpdir' && candidate.location !== 'workspaces_dir') ||
      !isSafeCandidateName(name)
    ) {
      skippedNames.push(typeof name === 'string' ? name : String(name));
      continue;
    }
    const baseResolved = path.resolve(candidate.location === 'tmpdir' ? deps.tmpDir : deps.workspacesDir);
    const fullPath = path.resolve(baseResolved, name);
    if (path.dirname(fullPath) !== baseResolved) {
      skippedNames.push(name);
      continue;
    }
    // Containment both ways: never move the quarantine root into itself, nor a
    // directory that contains the quarantine root.
    if (pathContainsDir(fullPath, quarantineRootResolved) || pathContainsDir(quarantineRootResolved, fullPath)) {
      skippedNames.push(name);
      warnings.push(`Skipped ${name}: overlaps quarantine root ${quarantineRootResolved}`);
      continue;
    }
    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch {
      skippedNames.push(name);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      skippedNames.push(name);
      continue;
    }
    if (matchesAnyActiveRun(name, deps.activeRunIds)) {
      skippedNames.push(name);
      continue;
    }
    const ageMs = nowMs - stat.mtimeMs;
    if (ageMs < minAgeMs) {
      skippedNames.push(name);
      continue;
    }
    const sizeBytes = await computeDirSizeBytes(fullPath);
    const quarantinePath = path.join(jobDir, `${String(i).padStart(3, '0')}_${name}`);
    try {
      await fs.rename(fullPath, quarantinePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EXDEV') {
        warnings.push(
          `EXDEV moving ${name}: source left in place at ${fullPath} (no non-atomic fallback across mount points)`,
        );
      } else {
        warnings.push(`rename failed for ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      skippedNames.push(name);
      continue;
    }
    movedCount += 1;
    movedBytes += sizeBytes;
    manifestEntries.push({ originalPath: fullPath, quarantinePath, sizeBytes, ageMs, movedAt: nowMs });
  }

  const manifest = {
    version: 1,
    quarantinedAt: new Date(nowMs).toISOString(),
    allowedBaseDirs: [path.resolve(deps.tmpDir), path.resolve(deps.workspacesDir)],
    entries: manifestEntries,
  };
  const manifestPath = path.join(jobDir, 'manifest.json');
  const tmpManifestPath = path.join(jobDir, `.manifest-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await fs.open(tmpManifestPath, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2));
  } finally {
    await handle.close();
  }
  await fs.rename(tmpManifestPath, manifestPath);

  return { jobDir, manifestPath, movedCount, movedBytes, skippedNames, warnings };
}

export async function restoreSandboxQuarantineJob(
  jobDir: string,
): Promise<{ restoredCount: number; failures: SandboxQuarantineRestoreFailure[] }> {
  const jobResolved = path.resolve(jobDir);
  const manifestPath = path.join(jobResolved, 'manifest.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Unable to read quarantine manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !Array.isArray((manifest as { entries?: unknown }).entries)
  ) {
    throw new Error(`Malformed quarantine manifest at ${manifestPath}: missing entries array`);
  }

  // Bind restore targets to the base directories this job quarantined from, so a
  // forged manifest cannot direct renames to arbitrary paths. Manifests without a
  // valid allowedBaseDirs array are rejected entry-by-entry (fail closed).
  const rawBaseDirs = (manifest as { allowedBaseDirs?: unknown }).allowedBaseDirs;
  const allowedBaseDirs: string[] | null =
    Array.isArray(rawBaseDirs) && rawBaseDirs.length > 0 && rawBaseDirs.every((d) => typeof d === 'string' && d.length > 0)
      ? rawBaseDirs.map((d) => path.resolve(d as string))
      : null;

  const failures: SandboxQuarantineRestoreFailure[] = [];
  let restoredCount = 0;
  const entries = (manifest as { entries: unknown[] }).entries;
  for (const entry of entries) {
    const record = entry as { originalPath?: unknown; quarantinePath?: unknown } | null;
    const originalPath = record?.originalPath;
    const name = typeof originalPath === 'string' && originalPath.length > 0 ? path.basename(originalPath) : 'unknown';
    try {
      if (typeof originalPath !== 'string' || typeof record?.quarantinePath !== 'string') {
        throw new Error('malformed manifest entry: originalPath/quarantinePath must be strings');
      }
      const originalResolved = path.resolve(originalPath);
      if (allowedBaseDirs === null) {
        throw new Error('manifest missing valid allowedBaseDirs: refusing unconstrained restore target');
      }
      if (!allowedBaseDirs.includes(path.dirname(originalResolved))) {
        throw new Error(`originalPath outside allowedBaseDirs: ${originalPath}`);
      }
      const quarantinePath = path.resolve(record.quarantinePath);
      if (!pathContainsDir(jobResolved, quarantinePath)) {
        throw new Error(`quarantinePath escapes jobDir: ${record.quarantinePath}`);
      }
      const qstat = await fs.lstat(quarantinePath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') throw new Error(`quarantined item missing: ${quarantinePath}`);
        throw err;
      });
      if (qstat.isSymbolicLink()) {
        throw new Error(`refusing to restore symbolic link: ${quarantinePath}`);
      }
      try {
        await fs.lstat(originalResolved);
        throw new Error(`original path already exists: ${originalResolved}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      const parentDir = path.dirname(originalResolved);
      const parentStat = await fs.lstat(parentDir).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') throw new Error(`original parent directory missing: ${parentDir}`);
        throw err;
      });
      if (!parentStat.isDirectory()) {
        throw new Error(`original parent is not a directory: ${parentDir}`);
      }
      await fs.rename(quarantinePath, originalResolved);
      restoredCount += 1;
    } catch (err) {
      failures.push({ name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { restoredCount, failures };
}
