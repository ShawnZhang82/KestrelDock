import fs from 'node:fs/promises';
import path from 'node:path';
import type { LifecycleManager } from './lifecycle-manager.js';

/** Structural alias for the real LifecycleManager.status() payload. */
export type LifecycleStatus = Awaited<ReturnType<LifecycleManager['status']>>;

export const STORAGE_SNAPSHOT_VERSION = 1;
export const STORAGE_SNAPSHOT_FILE = 'storage-snapshots.jsonl';
export const DEFAULT_GROWTH_DAYS = 30;
export const MIN_GROWTH_DAYS = 1;
export const MAX_GROWTH_DAYS = 365;

const ROOT_KINDS = ['runs', 'outputs', 'conversations'] as const;
const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface StorageSnapshotRootStats {
  files: number;
  bytes: number;
}

export interface StorageSnapshotRecord {
  version: typeof STORAGE_SNAPSHOT_VERSION;
  localDate: string;
  nodeId: string;
  capturedAt: string;
  roots: Record<(typeof ROOT_KINDS)[number], StorageSnapshotRootStats>;
  totals: StorageSnapshotRootStats;
  filesystem: {
    totalBytes: number;
    capacityUsedBytes: number;
    freeBytes: number;
    availableBytes: number;
    usedPercent: number;
    level: string;
  } | null;
  quarantineJobs: number;
}

export interface StorageGrowthPoint {
  localDate: string;
  capturedAt: string;
  /** Sum of managed roots (runs, outputs, conversations). */
  totalBytes: number;
  /** Filesystem-level capacity metrics; null when the probe failed. */
  filesystemTotalBytes: number | null;
  filesystemCapacityUsedBytes: number | null;
  filesystemFreeBytes: number | null;
  filesystemAvailableBytes: number | null;
  filesystemUsedPercent: number | null;
  deltaBytes: number | null;
  growthPercent: number | null;
}

export interface StorageGrowthReport {
  status: 'empty' | 'ok';
  days: number;
  points: StorageGrowthPoint[];
}

export interface StorageSnapshotStoreOptions {
  userDataDir: string;
  nodeId: string;
  now?: () => number;
}

export interface StorageSnapshotAppendResult {
  written: boolean;
  snapshot: StorageSnapshotRecord;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeCount(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function localDateOf(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

function localDateMinusDays(timestampMs: number, days: number): string {
  const date = new Date(timestampMs);
  // Calendar arithmetic avoids 23/25-hour DST transitions changing the date window.
  date.setDate(date.getDate() - days);
  return localDateOf(date.getTime());
}

const appendQueues = new Map<string, Promise<void>>();

async function withAppendLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = appendQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  appendQueues.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (appendQueues.get(key) === current) appendQueues.delete(key);
  }
}

function parseRecord(raw: string): StorageSnapshotRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== STORAGE_SNAPSHOT_VERSION) return null;
  if (typeof record.localDate !== 'string' || !LOCAL_DATE_PATTERN.test(record.localDate)) return null;
  if (typeof record.nodeId !== 'string' || record.nodeId === '') return null;
  if (typeof record.capturedAt !== 'string' || !Number.isFinite(Date.parse(record.capturedAt))) return null;
  if (!isNonNegativeCount(record.quarantineJobs)) return null;

  const rootsRaw = record.roots;
  if (typeof rootsRaw !== 'object' || rootsRaw === null) return null;
  const roots = {} as Record<(typeof ROOT_KINDS)[number], StorageSnapshotRootStats>;
  for (const kind of ROOT_KINDS) {
    const entry = (rootsRaw as Record<string, unknown>)[kind];
    if (typeof entry !== 'object' || entry === null) return null;
    const stats = entry as Record<string, unknown>;
    if (!isNonNegativeCount(stats.files) || !isNonNegativeCount(stats.bytes)) return null;
    roots[kind] = { files: stats.files, bytes: stats.bytes };
  }

  const totalsRaw = record.totals;
  if (typeof totalsRaw !== 'object' || totalsRaw === null) return null;
  const totals = totalsRaw as Record<string, unknown>;
  if (!isNonNegativeCount(totals.files) || !isNonNegativeCount(totals.bytes)) return null;

  let filesystem: StorageSnapshotRecord['filesystem'] = null;
  if (record.filesystem !== null && record.filesystem !== undefined) {
    const fsRaw = record.filesystem;
    if (typeof fsRaw !== 'object' || fsRaw === null) return null;
    const fsEntry = fsRaw as Record<string, unknown>;
    if (!isNonNegativeCount(fsEntry.totalBytes)
      || !isNonNegativeCount(fsEntry.capacityUsedBytes)
      || !isNonNegativeCount(fsEntry.freeBytes)
      || !isNonNegativeCount(fsEntry.availableBytes)
      || !isFiniteNumber(fsEntry.usedPercent)
      || typeof fsEntry.level !== 'string') {
      return null;
    }
    filesystem = {
      totalBytes: fsEntry.totalBytes,
      capacityUsedBytes: fsEntry.capacityUsedBytes,
      freeBytes: fsEntry.freeBytes,
      availableBytes: fsEntry.availableBytes,
      usedPercent: fsEntry.usedPercent,
      level: fsEntry.level,
    };
  }

  return {
    version: STORAGE_SNAPSHOT_VERSION,
    localDate: record.localDate,
    nodeId: record.nodeId,
    capturedAt: record.capturedAt,
    roots,
    totals: { files: totals.files, bytes: totals.bytes },
    filesystem,
    quarantineJobs: record.quarantineJobs,
  };
}

export class StorageSnapshotStore {
  private readonly filePath: string;
  private readonly nodeId: string;
  private readonly now: () => number;

  constructor(options: StorageSnapshotStoreOptions) {
    this.filePath = path.join(path.resolve(options.userDataDir), STORAGE_SNAPSHOT_FILE);
    this.nodeId = options.nodeId;
    this.now = options.now ?? Date.now;
  }

  get snapshotPath(): string {
    return this.filePath;
  }

  /**
   * Reads all valid records for this node, oldest-first. Tolerates a missing
   * file, a torn final line, and any corrupted records (skipped silently).
   */
  private async readRecords(): Promise<StorageSnapshotRecord[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: StorageSnapshotRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const record = parseRecord(trimmed);
      if (record && record.nodeId === this.nodeId) records.push(record);
    }
    records.sort((a, b) =>
      a.localDate === b.localDate
        ? a.capturedAt.localeCompare(b.capturedAt)
        : a.localDate.localeCompare(b.localDate),
    );
    return records;
  }

  /**
   * Appends a daily snapshot for (localDate, nodeId). Idempotent: a repeated
   * call on the same local calendar day returns the existing snapshot without
   * appending a new line. History is never overwritten or deleted.
   */
  async appendWithResult(status: LifecycleStatus): Promise<StorageSnapshotAppendResult> {
    const lockKey = `${this.filePath}\0${this.nodeId}`;
    return withAppendLock(lockKey, async () => {
      const capturedAtMs = this.now();
      const localDate = localDateOf(capturedAtMs);
      const existing = (await this.readRecords())
        .find((record) => record.localDate === localDate);
      if (existing) return { written: false, snapshot: existing };

      const roots = {} as Record<(typeof ROOT_KINDS)[number], StorageSnapshotRootStats>;
    let totalFiles = 0;
    let totalBytes = 0;
    for (const kind of ROOT_KINDS) {
      const root = status.roots[kind];
      if (!isNonNegativeCount(root.files) || !isNonNegativeCount(root.bytes)) {
        throw new Error('Invalid status root stats for ' + kind);
      }
      roots[kind] = { files: root.files, bytes: root.bytes };
      totalFiles += root.files;
      totalBytes += root.bytes;
    }

    let filesystem: StorageSnapshotRecord['filesystem'] = null;
    if (status.filesystem !== null) {
      const fsStatus = status.filesystem;
      if (!isNonNegativeCount(fsStatus.totalBytes)
        || !isNonNegativeCount(fsStatus.capacityUsedBytes)
        || !isNonNegativeCount(fsStatus.freeBytes)
        || !isNonNegativeCount(fsStatus.availableBytes)
        || !isFiniteNumber(fsStatus.usedPercent)) {
        throw new Error('Invalid status filesystem stats');
      }
      filesystem = {
        totalBytes: fsStatus.totalBytes,
        capacityUsedBytes: fsStatus.capacityUsedBytes,
        freeBytes: fsStatus.freeBytes,
        availableBytes: fsStatus.availableBytes,
        usedPercent: fsStatus.usedPercent,
        level: fsStatus.level,
      };
    }

    if (!isNonNegativeCount(status.quarantineJobs)) {
      throw new Error('Invalid status quarantine job count');
    }

    const record: StorageSnapshotRecord = {
      version: STORAGE_SNAPSHOT_VERSION,
      localDate,
      nodeId: this.nodeId,
      capturedAt: new Date(capturedAtMs).toISOString(),
      roots,
      totals: { files: totalFiles, bytes: totalBytes },
      filesystem,
      quarantineJobs: status.quarantineJobs,
    };

      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.appendFile(this.filePath, JSON.stringify(record) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'a',
      });
      return { written: true, snapshot: record };
    });
  }

  async append(status: LifecycleStatus): Promise<StorageSnapshotRecord> {
    return (await this.appendWithResult(status)).snapshot;
  }

  /**
   * Read-only growth report over the last `days` local calendar days
   * (default 30, valid range 1..365). Points are ordered oldest-first and
   * deltas are computed between adjacent real snapshots only; no interpolation
   * or fabricated dates. The first point in the window has null delta/growth.
   */
  async readGrowth(days: number = DEFAULT_GROWTH_DAYS): Promise<StorageGrowthReport> {
    if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
      throw new Error('Growth days must be an integer between '
        + MIN_GROWTH_DAYS + ' and ' + MAX_GROWTH_DAYS);
    }
    const cutoff = localDateMinusDays(this.now(), days - 1);
    const records = (await this.readRecords()).filter((record) => record.localDate >= cutoff);
    const points: StorageGrowthPoint[] = [];
    let previous: StorageSnapshotRecord | null = null;
    for (const record of records) {
      const deltaBytes = previous ? record.totals.bytes - previous.totals.bytes : null;
      const growthPercent = previous && previous.totals.bytes > 0 && deltaBytes !== null
        ? Math.round((deltaBytes / previous.totals.bytes) * 1000) / 10
        : null;
      points.push({
        localDate: record.localDate,
        capturedAt: record.capturedAt,
        totalBytes: record.totals.bytes,
        filesystemTotalBytes: record.filesystem?.totalBytes ?? null,
        filesystemCapacityUsedBytes: record.filesystem?.capacityUsedBytes ?? null,
        filesystemFreeBytes: record.filesystem?.freeBytes ?? null,
        filesystemAvailableBytes: record.filesystem?.availableBytes ?? null,
        filesystemUsedPercent: record.filesystem?.usedPercent ?? null,
        deltaBytes,
        growthPercent,
      });
      previous = record;
    }
    return {
      status: points.length === 0 ? 'empty' : 'ok',
      days,
      points,
    };
  }
}