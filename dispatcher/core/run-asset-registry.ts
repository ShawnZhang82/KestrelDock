import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import type { ArtifactEntry, TaskRecord } from './types.js';
import type { StateStore } from './state-store.js';
import { getAuditTenantId } from './tenant-scope.js';

export type RunAssetKind =
  | 'task_record' | 'request' | 'result' | 'audit' | 'metrics' | 'event_records'
  | 'request_file' | 'result_file' | 'event_log' | 'worker_log'
  | 'artifact' | 'output_mirror' | 'conversation';
export type RunAssetStorage = 'sqlite' | 'runs' | 'outputs' | 'conversations';
export type RunAssetState = 'available' | 'missing' | 'blocked';

export interface RunAsset {
  assetId: string;
  runId: string;
  kind: RunAssetKind;
  name: string;
  storage: RunAssetStorage;
  locator: string;
  path: string | null;
  relativePath: string | null;
  mimeType: string | null;
  state: RunAssetState;
  stateReason: string | null;
  sizeBytes: number | null;
  modifiedAt: string | null;
  sha256: string | null;
  expectedSha256: string | null;
  relatedAssetId: string | null;
  eventCount?: number;
}

export interface OpenRunArtifactStream {
  asset: RunAsset;
  stream: Readable;
  close(): Promise<void>;
}

export interface RunAssetListOptions {
  runId?: string;
  /** Optional exact tenant scope; omitted means trusted local/operator access. */
  tenantId?: string;
  kind?: RunAssetKind;
  limit?: number;
  offset?: number;
}
export interface RunAssetSummary {
  runCount: number;
  assetCount: number;
  fileCount: number;
  virtualRecordCount: number;
  totalBytes: number;
  mirroredBytes: number;
  missingCount: number;
  blockedCount: number;
  byKind: Record<string, number>;
  generatedAt: string;
}
export interface RunAssetListResult {
  items: RunAsset[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  summary: RunAssetSummary;
}
export interface RunAssetVerificationItem {
  assetId: string;
  runId: string;
  kind: RunAssetKind;
  path: string | null;
  state: 'match' | 'mismatch' | 'hashed' | 'missing' | 'blocked';
  expectedSha256: string | null;
  actualSha256: string | null;
  sizeBytes: number | null;
  message: string;
}
export interface RunAssetVerificationResult {
  checked: number;
  totalFiles: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  matched: number;
  mismatched: number;
  missing: number;
  blocked: number;
  hashedWithoutExpected: number;
  items: RunAssetVerificationItem[];
  generatedAt: string;
}

export interface DuplicateAuditFile {
  assetId: string;
  runId: string;
  kind: 'artifact' | 'output_mirror';
  name: string;
  storage: 'runs' | 'outputs';
  path: string;
  sizeBytes: number;
  relatedAssetId: string | null;
  physicalFileId: string;
}

export interface DuplicateContentGroup {
  sha256: string;
  sizeBytes: number;
  fileCount: number;
  physicalCopyCount: number;
  declaredMirrorCount: number;
  independentPhysicalCopyCount: number;
  grossDuplicateBytes: number;
  independentDuplicateBytes: number;
  includesDeclaredOutputMirrors: boolean;
  files: DuplicateAuditFile[];
}

export interface DuplicateAuditResult {
  scope: 'registered_artifacts_and_output_mirrors';
  runCount: number;
  candidateFiles: number;
  artifactCandidateFiles: number;
  outputMirrorCandidateFiles: number;
  hashedFiles: number;
  skippedByUniqueSize: number;
  missingFiles: number;
  blockedFiles: number;
  hashErrors: number;
  metadataMismatchFiles: number;
  bytesHashed: number;
  duplicateGroupsTotal: number;
  duplicateFileCount: number;
  declaredMirrorOnlyGroupsTotal: number;
  independentDuplicateGroupsTotal: number;
  crossRunDuplicateGroupsTotal: number;
  sameRunDuplicateGroupsTotal: number;
  grossDuplicateBytes: number;
  declaredMirrorBytesInDuplicateGroups: number;
  independentDuplicateBytes: number;
  crossRunDuplicateBytes: number;
  sameRunDuplicateBytes: number;
  limit: number;
  hasMore: boolean;
  groups: DuplicateContentGroup[];
  generatedAt: string;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}
function safeRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId) && runId !== '.' && runId !== '..';
}
function parseArtifacts(task: TaskRecord): ArtifactEntry[] {
  if (!task.artifactsJson) return [];
  try {
    const value: unknown = JSON.parse(task.artifactsJson);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is ArtifactEntry => {
      if (!item || typeof item !== 'object') return false;
      const candidate = item as Partial<ArtifactEntry>;
      return typeof candidate.name === 'string' && typeof candidate.relativePath === 'string'
        && typeof candidate.mimeType === 'string' && typeof candidate.sizeBytes === 'number';
    });
  } catch {
    return [];
  }
}
function makeAssetId(runId: string, kind: RunAssetKind, locator: string): string {
  return runId + '::' + kind + '::' + encodeURIComponent(locator);
}
interface HashedFile {
  sha256: string;
  sizeBytes: number;
  device: string;
  inode: string;
}

function hashFileNoFollow(filePath: string): HashedFile {
  const pathStat = fs.lstatSync(filePath);
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) throw new Error('not_a_regular_file');
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.dev !== pathStat.dev || before.ino !== pathStat.ino) {
      throw new Error('file_identity_changed_before_hash');
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    const after = fs.fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || position !== after.size) {
      throw new Error('file_changed_during_hash');
    }
    return {
      sha256: hash.digest('hex'),
      sizeBytes: after.size,
      device: String(after.dev),
      inode: String(after.ino),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export class RunAssetRegistry {
  constructor(private readonly stateStore: StateStore) {}

  public list(options: RunAssetListOptions = {}): RunAssetListResult {
    const { tasks, assets: allAssets } = this.collectAssets(options.runId, options.tenantId);
    const filtered = options.kind ? allAssets.filter((asset) => asset.kind === options.kind) : allAssets;
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 250), 1), 1000);
    const offset = Math.min(Math.max(Math.floor(options.offset ?? 0), 0), 10_000_000);
    const items = filtered.slice(offset, offset + limit);
    return {
      items,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + items.length < filtered.length,
      summary: this.summarize(tasks.length, allAssets),
    };
  }

  public show(assetIdValue: string): RunAsset | null {
    const separator = assetIdValue.indexOf('::');
    if (separator <= 0) return null;
    const runId = assetIdValue.slice(0, separator);
    if (!safeRunId(runId)) return null;
    return this.list({ runId, limit: 1000 }).items.find((asset) => asset.assetId === assetIdValue) ?? null;
  }

  /**
   * Opens one registered binary Artifact from a stable, already-verified file
   * descriptor. Hashing and streaming use the same descriptor to avoid a
   * path-swap between integrity verification and download.
   */
  public async openArtifactStream(
    runIdValue: string,
    artifactName: string,
    expectedSha256?: string,
  ): Promise<OpenRunArtifactStream> {
    if (!safeRunId(runIdValue)) throw new Error('Invalid artifact run_id.');
    if (!artifactName || artifactName.length > 255
      || path.basename(artifactName) !== artifactName
      || artifactName === '.' || artifactName === '..'
      || artifactName.includes(String.fromCharCode(92))
      || artifactName.includes(String.fromCharCode(0))) {
      throw new Error('Invalid artifact name.');
    }
    if (expectedSha256 !== undefined && !SHA256_PATTERN.test(expectedSha256)) {
      throw new Error('Invalid expected artifact SHA-256.');
    }

    const matches = this.list({ runId: runIdValue, kind: 'artifact', limit: 1000 }).items
      .filter((asset) => asset.name === artifactName);
    if (matches.length !== 1) {
      throw new Error(matches.length === 0 ? 'Registered artifact not found.' : 'Artifact name is ambiguous.');
    }
    const asset = matches[0]!;
    if (asset.state !== 'available' || asset.storage !== 'runs' || !asset.path || !asset.relativePath) {
      throw new Error('Artifact is not available for secure streaming.');
    }

    const root = path.resolve(this.stateStore.runsDir);
    const runDir = path.resolve(this.stateStore.getRunDir(runIdValue));
    const relative = path.normalize(asset.relativePath);
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')
      || !relative.startsWith('artifacts' + path.sep)
      || path.basename(relative) !== artifactName
      || path.resolve(runDir, relative) !== path.resolve(asset.path)) {
      throw new Error('Registered artifact path is invalid.');
    }

    const rootReal = fs.realpathSync(root);
    const runDirStat = fs.lstatSync(runDir);
    if (!runDirStat.isDirectory() || runDirStat.isSymbolicLink()) {
      throw new Error('Artifact run directory is not a safe directory.');
    }
    const runDirReal = fs.realpathSync(runDir);
    if (!isWithin(rootReal, runDirReal)) throw new Error('Artifact run directory escapes registered storage.');

    const targetStat = fs.lstatSync(asset.path);
    if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
      throw new Error('Artifact path is not a regular file.');
    }
    const targetReal = fs.realpathSync(asset.path);
    if (!isWithin(runDirReal, targetReal)) throw new Error('Artifact path escapes its run directory.');

    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const handle = await fsp.open(asset.path, fs.constants.O_RDONLY | noFollow);
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await handle.close();
    };

    try {
      const openedStat = await handle.stat();
      if (!openedStat.isFile() || openedStat.dev !== targetStat.dev || openedStat.ino !== targetStat.ino) {
        throw new Error('Artifact changed while it was being opened.');
      }

      const hash = crypto.createHash('sha256');
      const buffer = Buffer.allocUnsafe(128 * 1024);
      let offset = 0;
      while (offset < openedStat.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, openedStat.size - offset), offset);
        if (bytesRead <= 0) throw new Error('Artifact ended before its registered size.');
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const afterHashStat = await handle.stat();
      if (afterHashStat.size !== openedStat.size
        || afterHashStat.mtimeMs !== openedStat.mtimeMs
        || afterHashStat.ino !== openedStat.ino
        || afterHashStat.dev !== openedStat.dev) {
        throw new Error('Artifact changed during integrity verification.');
      }

      const actualSha256 = hash.digest('hex');
      const requiredSha = expectedSha256?.toLowerCase() ?? asset.expectedSha256?.toLowerCase() ?? null;
      if (requiredSha && actualSha256 !== requiredSha) {
        throw new Error('Artifact SHA-256 does not match the required digest.');
      }

      const stream = Readable.from((async function* () {
        let readOffset = 0;
        const streamHash = crypto.createHash('sha256');
        const chunkBuffer = Buffer.allocUnsafe(128 * 1024);
        try {
          while (readOffset < openedStat.size) {
            const { bytesRead } = await handle.read(
              chunkBuffer, 0, Math.min(chunkBuffer.length, openedStat.size - readOffset), readOffset,
            );
            if (bytesRead <= 0) throw new Error('Artifact stream ended unexpectedly.');
            readOffset += bytesRead;
            const chunk = Buffer.from(chunkBuffer.subarray(0, bytesRead));
            streamHash.update(chunk);
            yield chunk;
          }
          const streamedSha256 = streamHash.digest('hex');
          const finalStat = await handle.stat();
          if (streamedSha256 !== actualSha256
            || finalStat.size !== openedStat.size
            || finalStat.mtimeMs !== openedStat.mtimeMs
            || finalStat.ino !== openedStat.ino
            || finalStat.dev !== openedStat.dev) {
            throw new Error('Artifact changed while it was being streamed.');
          }
        } finally {
          await close();
        }
      })());

      return {
        asset: {
          ...asset,
          state: 'available',
          sizeBytes: openedStat.size,
          sha256: actualSha256,
          expectedSha256: asset.expectedSha256,
        },
        stream,
        close,
      };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  public verify(options: { runId?: string; tenantId?: string; kind?: RunAssetKind; limit?: number; offset?: number } = {}): RunAssetVerificationResult {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 250), 1), 1000);
    const offset = Math.min(Math.max(Math.floor(options.offset ?? 0), 0), 10_000_000);
    const { assets: allAssets } = this.collectAssets(options.runId, options.tenantId);
    const fileAssets = allAssets.filter((asset) => asset.storage !== 'sqlite' && (!options.kind || asset.kind === options.kind));
    const assets = fileAssets.slice(offset, offset + limit);
    const items: RunAssetVerificationItem[] = [];
    for (const asset of assets) {
      if (asset.state === 'missing') {
        items.push({
          assetId: asset.assetId, runId: asset.runId, kind: asset.kind, path: asset.path,
          state: 'missing', expectedSha256: asset.expectedSha256, actualSha256: null,
          sizeBytes: null, message: 'File is missing from its registered storage location.',
        });
        continue;
      }
      if (asset.state === 'blocked' || !asset.path) {
        items.push({
          assetId: asset.assetId, runId: asset.runId, kind: asset.kind, path: asset.path,
          state: 'blocked', expectedSha256: asset.expectedSha256, actualSha256: null,
          sizeBytes: null, message: asset.stateReason ?? 'File failed path safety checks.',
        });
        continue;
      }
      try {
        const actual = hashFileNoFollow(asset.path);
        const expected = asset.expectedSha256 && SHA256_PATTERN.test(asset.expectedSha256)
          ? asset.expectedSha256.toLowerCase() : null;
        const state = expected ? (actual.sha256 === expected ? 'match' : 'mismatch') : 'hashed';
        items.push({
          assetId: asset.assetId, runId: asset.runId, kind: asset.kind, path: asset.path, state,
          expectedSha256: expected, actualSha256: actual.sha256, sizeBytes: actual.sizeBytes,
          message: expected
            ? (state === 'match' ? 'SHA-256 matches registered metadata.' : 'SHA-256 differs from registered metadata.')
            : 'SHA-256 computed; no source hash was registered for comparison.',
        });
      } catch (error) {
        items.push({
          assetId: asset.assetId, runId: asset.runId, kind: asset.kind, path: asset.path,
          state: 'blocked', expectedSha256: asset.expectedSha256, actualSha256: null,
          sizeBytes: null, message: error instanceof Error ? error.message : 'Unable to safely read file.',
        });
      }
    }
    return {
      checked: items.length,
      totalFiles: fileAssets.length,
      limit,
      offset,
      hasMore: offset + items.length < fileAssets.length,
      matched: items.filter((item) => item.state === 'match').length,
      mismatched: items.filter((item) => item.state === 'mismatch').length,
      missing: items.filter((item) => item.state === 'missing').length,
      blocked: items.filter((item) => item.state === 'blocked').length,
      hashedWithoutExpected: items.filter((item) => item.state === 'hashed').length,
      items,
      generatedAt: new Date().toISOString(),
    };
  }

  public auditDuplicates(options: { runId?: string; tenantId?: string; limit?: number } = {}): DuplicateAuditResult {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 500);
    const { tasks, assets } = this.collectAssets(options.runId, options.tenantId);
    const candidates = assets.filter((asset) => asset.kind === 'artifact' || asset.kind === 'output_mirror');
    const available = candidates.filter((asset) => asset.state === 'available' && asset.path && asset.sizeBytes !== null);
    const missingFiles = candidates.filter((asset) => asset.state === 'missing').length;
    const blockedFiles = candidates.filter((asset) => asset.state === 'blocked').length;

    // Identical bytes must have identical sizes; avoid hashing files whose size is unique.
    const bySize = new Map<number, RunAsset[]>();
    for (const asset of available) {
      const size = asset.sizeBytes ?? 0;
      const bucket = bySize.get(size) ?? [];
      bucket.push(asset);
      bySize.set(size, bucket);
    }

    const hashGroups = new Map<string, Array<DuplicateAuditFile & { expectedSha256: string | null }>>();
    let hashedFiles = 0;
    let bytesHashed = 0;
    let hashErrors = 0;
    let metadataMismatchFiles = 0;
    let skippedByUniqueSize = 0;

    for (const [size, bucket] of bySize) {
      if (bucket.length < 2) {
        skippedByUniqueSize += bucket.length;
        continue;
      }
      for (const asset of bucket) {
        if (!asset.path) continue;
        try {
          const hashed = hashFileNoFollow(asset.path);
          hashedFiles += 1;
          bytesHashed += hashed.sizeBytes;
          if (asset.expectedSha256 && SHA256_PATTERN.test(asset.expectedSha256)
            && asset.expectedSha256.toLowerCase() !== hashed.sha256) {
            metadataMismatchFiles += 1;
          }
          const file: DuplicateAuditFile & { expectedSha256: string | null } = {
            assetId: asset.assetId,
            runId: asset.runId,
            kind: asset.kind as 'artifact' | 'output_mirror',
            name: asset.name,
            storage: asset.storage as 'runs' | 'outputs',
            path: asset.path,
            sizeBytes: hashed.sizeBytes,
            relatedAssetId: asset.relatedAssetId,
            physicalFileId: hashed.device + ':' + hashed.inode,
            expectedSha256: asset.expectedSha256,
          };
          const group = hashGroups.get(hashed.sha256) ?? [];
          group.push(file);
          hashGroups.set(hashed.sha256, group);
        } catch {
          hashErrors += 1;
        }
      }
      // Keep this local binding to make the size prefilter explicit in the audit record.
      void size;
    }

    const groups: DuplicateContentGroup[] = [];
    let duplicateFileCount = 0;
    let declaredMirrorOnlyGroupsTotal = 0;
    let independentDuplicateGroupsTotal = 0;
    let crossRunDuplicateGroupsTotal = 0;
    let sameRunDuplicateGroupsTotal = 0;
    let grossDuplicateBytes = 0;
    let declaredMirrorBytesInDuplicateGroups = 0;
    let independentDuplicateBytes = 0;
    let crossRunDuplicateBytes = 0;
    let sameRunDuplicateBytes = 0;

    for (const [sha256, files] of hashGroups) {
      if (files.length < 2) continue;
      const physicalIds = new Set(files.map((file) => file.physicalFileId));
      if (physicalIds.size < 2) continue;

      const artifactIds = new Set(files
        .filter((file) => file.kind === 'artifact')
        .map((file) => file.assetId));
      const declaredMirrors = files.filter((file) =>
        file.kind === 'output_mirror' && file.relatedAssetId !== null
        && artifactIds.has(file.relatedAssetId),
      );
      const declaredMirrorIds = new Set(declaredMirrors.map((file) => file.assetId));
      const independentFiles = files.filter((file) => !declaredMirrorIds.has(file.assetId));
      const independentPhysicalIds = new Set(independentFiles.map((file) => file.physicalFileId));
      const artifactFiles = files.filter((file) => file.kind === 'artifact');
      const artifactPhysicalIds = new Set(artifactFiles.map((file) => file.physicalFileId));
      const artifactRunIds = new Set(artifactFiles.map((file) => file.runId));
      const artifactCopiesByRun = new Map<string, Set<string>>();
      for (const file of artifactFiles) {
        const runCopies = artifactCopiesByRun.get(file.runId) ?? new Set<string>();
        runCopies.add(file.physicalFileId);
        artifactCopiesByRun.set(file.runId, runCopies);
      }
      const sameRunExtraCopies = Array.from(artifactCopiesByRun.values())
        .reduce((sum, copies) => sum + Math.max(0, copies.size - 1), 0);
      const crossRunExtraCopies = Math.max(0, artifactRunIds.size - 1);
      const sizeBytes = files[0]?.sizeBytes ?? 0;
      const groupGrossDuplicateBytes = sizeBytes * Math.max(0, physicalIds.size - 1);
      const groupIndependentDuplicateBytes = sizeBytes * Math.max(0, independentPhysicalIds.size - 1);
      const groupCrossRunDuplicateBytes = sizeBytes * crossRunExtraCopies;
      const groupSameRunDuplicateBytes = sizeBytes * sameRunExtraCopies;

      duplicateFileCount += files.length;
      if (declaredMirrors.length > 0 && independentPhysicalIds.size <= 1) declaredMirrorOnlyGroupsTotal += 1;
      if (independentPhysicalIds.size > 1) independentDuplicateGroupsTotal += 1;
      if (artifactRunIds.size > 1) crossRunDuplicateGroupsTotal += 1;
      if (sameRunExtraCopies > 0) sameRunDuplicateGroupsTotal += 1;
      grossDuplicateBytes += groupGrossDuplicateBytes;
      declaredMirrorBytesInDuplicateGroups += declaredMirrors.reduce((sum, file) => sum + file.sizeBytes, 0);
      independentDuplicateBytes += groupIndependentDuplicateBytes;
      crossRunDuplicateBytes += groupCrossRunDuplicateBytes;
      sameRunDuplicateBytes += groupSameRunDuplicateBytes;

      groups.push({
        sha256,
        sizeBytes,
        fileCount: files.length,
        physicalCopyCount: physicalIds.size,
        declaredMirrorCount: declaredMirrors.length,
        independentPhysicalCopyCount: independentPhysicalIds.size,
        grossDuplicateBytes: groupGrossDuplicateBytes,
        independentDuplicateBytes: groupIndependentDuplicateBytes,
        includesDeclaredOutputMirrors: declaredMirrors.length > 0,
        files: files.map(({ expectedSha256: _expected, ...file }) => file),
      });
    }

    groups.sort((a, b) =>
      b.independentDuplicateBytes - a.independentDuplicateBytes
      || b.grossDuplicateBytes - a.grossDuplicateBytes
      || a.sha256.localeCompare(b.sha256),
    );

    return {
      scope: 'registered_artifacts_and_output_mirrors',
      runCount: tasks.length,
      candidateFiles: candidates.length,
      artifactCandidateFiles: candidates.filter((asset) => asset.kind === 'artifact').length,
      outputMirrorCandidateFiles: candidates.filter((asset) => asset.kind === 'output_mirror').length,
      hashedFiles,
      skippedByUniqueSize,
      missingFiles,
      blockedFiles,
      hashErrors,
      metadataMismatchFiles,
      bytesHashed,
      duplicateGroupsTotal: groups.length,
      duplicateFileCount,
      declaredMirrorOnlyGroupsTotal,
      independentDuplicateGroupsTotal,
      crossRunDuplicateGroupsTotal,
      sameRunDuplicateGroupsTotal,
      grossDuplicateBytes,
      declaredMirrorBytesInDuplicateGroups,
      independentDuplicateBytes,
      crossRunDuplicateBytes,
      sameRunDuplicateBytes,
      limit,
      hasMore: groups.length > limit,
      groups: groups.slice(0, limit),
      generatedAt: new Date().toISOString(),
    };
  }

  private collectAssets(runId?: string, tenantId?: string): { tasks: TaskRecord[]; assets: RunAsset[] } {
    const allTasks = runId
      ? (safeRunId(runId) ? [this.stateStore.getTask(runId)].filter((t): t is TaskRecord => t !== null) : [])
      : this.stateStore.listAllTasks();
    const tasks = tenantId === undefined
      ? allTasks
      : allTasks.filter((task) => getAuditTenantId(task.auditContext) === tenantId);
    const assets: RunAsset[] = [];
    for (const task of tasks) assets.push(...this.buildTaskAssets(task));
    return { tasks, assets };
  }

  private summarize(runCount: number, assets: RunAsset[]): RunAssetSummary {
    const byKind: Record<string, number> = {};
    let totalBytes = 0;
    let mirroredBytes = 0;
    for (const asset of assets) {
      byKind[asset.kind] = (byKind[asset.kind] ?? 0) + 1;
      if (asset.storage !== 'sqlite' && asset.state === 'available') {
        totalBytes += asset.sizeBytes ?? 0;
        if (asset.kind === 'output_mirror') mirroredBytes += asset.sizeBytes ?? 0;
      }
    }
    return {
      runCount, assetCount: assets.length,
      fileCount: assets.filter((asset) => asset.storage !== 'sqlite').length,
      virtualRecordCount: assets.filter((asset) => asset.storage === 'sqlite').length,
      totalBytes, mirroredBytes,
      missingCount: assets.filter((asset) => asset.state === 'missing').length,
      blockedCount: assets.filter((asset) => asset.state === 'blocked').length,
      byKind, generatedAt: new Date().toISOString(),
    };
  }

  private buildTaskAssets(task: TaskRecord): RunAsset[] {
    if (!safeRunId(task.runId)) return [];
    const assets: RunAsset[] = [];
    const addRecord = (kind: RunAssetKind, name: string, locator: string, sizeBytes: number, eventCount?: number) => {
      assets.push({
        assetId: makeAssetId(task.runId, kind, locator), runId: task.runId, kind, name,
        storage: 'sqlite', locator, path: null, relativePath: null, mimeType: 'application/json',
        state: 'available', stateReason: null, sizeBytes, modifiedAt: task.updatedAt,
        sha256: null, expectedSha256: null, relatedAssetId: null,
        ...(eventCount === undefined ? {} : { eventCount }),
      });
    };

    addRecord('task_record', 'Task record', 'tasks/' + task.runId, Buffer.byteLength(JSON.stringify({
      runId: task.runId, batchId: task.batchId, role: task.role, status: task.status,
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    })));
    addRecord('request', 'Request payload', 'tasks/' + task.runId + '/request_json', Buffer.byteLength(task.requestJson));
    if (task.resultJson) addRecord('result', 'Result payload', 'tasks/' + task.runId + '/result_json', Buffer.byteLength(task.resultJson));
    if (task.auditJson) addRecord('audit', 'Audit record', 'tasks/' + task.runId + '/audit_json', Buffer.byteLength(task.auditJson));
    if (task.metricsJson) addRecord('metrics', 'Metrics record', 'tasks/' + task.runId + '/metrics_json', Buffer.byteLength(task.metricsJson));
    const eventCount = this.stateStore.getEventCount(task.runId);
    addRecord('event_records', 'Event records', 'task_events/' + task.runId, 0, eventCount);

    const runDir = this.stateStore.getRunDir(task.runId);
    const addRunFile = (name: string, kind: RunAssetKind, mimeType: string) => {
      this.addFileAsset(assets, task, kind, name, 'runs', this.stateStore.runsDir, path.join(runDir, name), mimeType, null, null);
    };
    addRunFile('request.json', 'request_file', 'application/json');
    addRunFile('result.json', 'result_file', 'application/json');
    addRunFile('events.jsonl', 'event_log', 'application/x-ndjson');

    if (this.isSafeDirectory(this.stateStore.runsDir, runDir)) {
      let names: string[] = [];
      try { names = fs.readdirSync(runDir); } catch { names = []; }
      for (const name of names) {
        if (name !== 'worker.log' && !/^worker\.log\.\d+$/.test(name)) continue;
        addRunFile(name, 'worker_log', 'text/plain; charset=utf-8');
      }
    }

    for (const art of parseArtifacts(task)) {
      const relative = path.normalize(art.relativePath);
      if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')
        || !relative.startsWith('artifacts' + path.sep) || path.basename(art.name) !== art.name) continue;
      const originalPath = path.resolve(runDir, relative);
      const originalId = makeAssetId(task.runId, 'artifact', relative);
      const expectedSha = typeof art.sha256 === 'string' && SHA256_PATTERN.test(art.sha256)
        ? art.sha256.toLowerCase() : null;
      this.addFileAsset(assets, task, 'artifact', art.name, 'runs', this.stateStore.runsDir, originalPath,
        art.mimeType, expectedSha, null, relative);

      const mirrorPath = this.stateStore.getOutputMirrorPath(task.runId, art.name, task.createdAt);
      this.addFileAsset(assets, task, 'output_mirror', art.name, 'outputs', this.stateStore.outputsDir,
        mirrorPath, art.mimeType, expectedSha, originalId,
        path.relative(this.stateStore.outputsDir, mirrorPath));
    }

    const conversationPath = this.stateStore.getConversationLogPath(task.runId, task.createdAt);
    this.addFileAsset(assets, task, 'conversation', task.runId + '.md', 'conversations',
      this.stateStore.conversationsDir, conversationPath, 'text/markdown; charset=utf-8',
      null, null, path.relative(this.stateStore.conversationsDir, conversationPath));
    return assets;
  }

  private isSafeDirectory(root: string, directory: string): boolean {
    try {
      const rootReal = fs.realpathSync(root);
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      return isWithin(rootReal, fs.realpathSync(directory));
    } catch {
      return false;
    }
  }

  private isBlockedDirectory(root: string, directory: string): boolean {
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
      return !isWithin(fs.realpathSync(root), fs.realpathSync(directory));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // An absent Run directory is a missing reference, not a blocked path.
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
  }

  private addFileAsset(
    assets: RunAsset[], task: TaskRecord, kind: RunAssetKind, name: string,
    storage: Exclude<RunAssetStorage, 'sqlite'>, root: string, target: string,
    mimeType: string, expectedSha256: string | null, relatedAssetId: string | null,
    relativePath?: string,
  ): void {
    const rootResolved = path.resolve(root);
    const targetResolved = path.resolve(target);
    const locator = relativePath ?? path.relative(rootResolved, targetResolved);
    const base = {
      assetId: makeAssetId(task.runId, kind, locator), runId: task.runId, kind, name,
      storage, locator, path: targetResolved, relativePath: locator, mimeType,
      expectedSha256, relatedAssetId,
    } as const;

    if (!isWithin(rootResolved, targetResolved)) {
      assets.push({ ...base, state: 'blocked', stateReason: 'Resolved path escapes its configured storage root.',
        sizeBytes: null, modifiedAt: null, sha256: expectedSha256 });
      return;
    }
    if (storage === 'runs' && this.isBlockedDirectory(rootResolved, path.join(rootResolved, task.runId))) {
      assets.push({ ...base, state: 'blocked',
        stateReason: 'Run directory is a symlink, non-directory, or escapes the configured storage root.',
        sizeBytes: null, modifiedAt: null, sha256: expectedSha256 });
      return;
    }
    try {
      const lstat = fs.lstatSync(targetResolved);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        assets.push({ ...base, state: 'blocked',
          stateReason: lstat.isSymbolicLink() ? 'Symbolic links are not followed by the asset registry.' : 'Path is not a regular file.',
          sizeBytes: null, modifiedAt: null, sha256: expectedSha256 });
        return;
      }
      const rootReal = fs.realpathSync(rootResolved);
      const targetReal = fs.realpathSync(targetResolved);
      if (!isWithin(rootReal, targetReal)) {
        assets.push({ ...base, state: 'blocked', stateReason: 'Real path escapes its configured storage root.',
          sizeBytes: null, modifiedAt: null, sha256: expectedSha256 });
        return;
      }
      const stat = fs.statSync(targetResolved);
      assets.push({ ...base, state: 'available', stateReason: null, sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(), sha256: expectedSha256 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      assets.push({ ...base, state: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'blocked',
        stateReason: code === 'ENOENT' || code === 'ENOTDIR' ? 'File is not present.' :
          (error instanceof Error ? error.message : 'Unable to inspect path.'),
        sizeBytes: null, modifiedAt: null, sha256: expectedSha256 });
    }
  }
}
