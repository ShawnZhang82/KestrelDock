import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PolicyViolationError } from './policy.js';

export const MAX_FILE_SNAPSHOT_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_SNAPSHOT_BYTES = 25 * 1024 * 1024;
export const MAX_CHANGES_DIFF_BYTES = 256 * 1024;

export interface RunFileJournalEntry {
  path: string;
  existed: boolean;
  rollbackable: boolean;
  reason?: string;
  snapshotFile?: string;
  beforeSha256: string | null;
  beforeSizeBytes: number;
  afterRecorded?: boolean;
  afterExisted?: boolean;
  afterSha256: string | null;
  afterSizeBytes: number;
  capturedAt: string;
  updatedAt: string;
}

export interface RunFileJournalManifest {
  version: 1;
  workspaceRoot: string;
  totalSnapshotBytes: number;
  rolledBackAt: string | null;
  entries: Record<string, RunFileJournalEntry>;
}

export interface RunRollbackFilePreview {
  path: string;
  action: 'restore' | 'delete';
  rollbackable: boolean;
  conflict: boolean;
  current_state: 'matches_after' | 'modified_externally' | 'missing' | 'unsafe_path';
  reason?: string;
}

export interface RunRollbackPreview {
  available: boolean;
  already_rolled_back: boolean;
  rolled_back_at: string | null;
  workspace_root: string | null;
  diff_available: boolean;
  changed_files: string[];
  conflict_count: number;
  files: RunRollbackFilePreview[];
}

export interface RunRollbackResult {
  ok: true;
  restored: string[];
  deleted: string[];
  skipped: string[];
  rolled_back_at: string;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function journalDirOf(runDir: string): string {
  return path.join(runDir, 'rollback-journal');
}

function manifestPathOf(runDir: string): string {
  return path.join(journalDirOf(runDir), 'manifest.json');
}

function snapshotsDirOf(runDir: string): string {
  return path.join(journalDirOf(runDir), 'files');
}

function normalizeSafeRelPath(relPath: string): string | null {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0')) return null;
  const segs = clean.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return null;
  return clean;
}

/**
 * Resolves `relativePath` inside `workspaceRoot` while refusing any symlink
 * traversal (either on intermediate directories or the target file itself).
 */
function resolveSafeWorkspaceTarget(
  workspaceRoot: string,
  relativePath: string,
): { ok: true; absPath: string; relPath: string } | { ok: false; reason: string } {
  const clean = normalizeSafeRelPath(relativePath);
  if (!clean) return { ok: false, reason: 'invalid_relative_path' };
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
  } catch {
    return { ok: false, reason: 'workspace_missing' };
  }
  const segs = clean.split('/');
  let cur = realRoot;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    if (!cur.startsWith(realRoot + path.sep)) {
      return { ok: false, reason: 'path_outside_workspace' };
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: 'symlink_forbidden' };
      }
      if (i < segs.length - 1 && !lst.isDirectory()) {
        return { ok: false, reason: 'parent_not_directory' };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        // Missing path is allowed for newly created / already-deleted files
        continue;
      }
      return { ok: false, reason: 'stat_error' };
    }
  }
  return { ok: true, absPath: cur, relPath: clean };
}

function loadManifest(runDir: string): RunFileJournalManifest | null {
  const file = manifestPathOf(runDir);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as RunFileJournalManifest;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // ignore malformed manifest
  }
  return null;
}

function saveManifest(runDir: string, manifest: RunFileJournalManifest): void {
  const dir = journalDirOf(runDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = manifestPathOf(runDir);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Pure-JS bounded unified diff generator (no external `diff`/`git` dependency).
 */
export function computeUnifiedDiff(
  relPath: string,
  beforeText: string | null,
  afterText: string | null,
  contextLines = 3,
): string {
  const aLines = beforeText === null ? [] : beforeText.replace(/\r\n/g, '\n').split('\n');
  const bLines = afterText === null ? [] : afterText.replace(/\r\n/g, '\n').split('\n');
  if (beforeText !== null && beforeText.endsWith('\n') && aLines[aLines.length - 1] === '') aLines.pop();
  if (afterText !== null && afterText.endsWith('\n') && bLines[bLines.length - 1] === '') bLines.pop();

  if (aLines.length === bLines.length && aLines.every((l, i) => l === bLines[i])) {
    return '';
  }

  const headerA = beforeText === null ? '/dev/null' : `a/${relPath}`;
  const headerB = afterText === null ? '/dev/null' : `b/${relPath}`;

  // Guard quadratic DP for very large files by emitting a compact full-file hunk
  if (aLines.length * bLines.length > 400_000) {
    const out = [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -1,${aLines.length} +1,${bLines.length} @@`,
      ...aLines.slice(0, 200).map((l) => `-${l}`),
      ...(aLines.length > 200 ? [`-... (${aLines.length - 200} more removed lines)`] : []),
      ...bLines.slice(0, 200).map((l) => `+${l}`),
      ...(bLines.length > 200 ? [`+... (${bLines.length - 200} more added lines)`] : []),
    ];
    return `${out.join('\n')}\n`;
  }

  // Standard LCS table
  const m = aLines.length;
  const n = bLines.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = aLines[i] === bLines[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  type Op = { kind: ' ' | '-' | '+'; line: string; aNo: number; bNo: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && aLines[i] === bLines[j]) {
      ops.push({ kind: ' ', line: aLines[i]!, aNo: i + 1, bNo: j + 1 });
      i += 1;
      j += 1;
    } else if (i < m && (j === n || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
      ops.push({ kind: '-', line: aLines[i]!, aNo: i + 1, bNo: j + 1 });
      i += 1;
    } else {
      ops.push({ kind: '+', line: bLines[j]!, aNo: i + 1, bNo: j + 1 });
      j += 1;
    }
  }

  // Group changed ops into hunks with surrounding context lines
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== ' ') changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return '';

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const lines: string[] = [`--- ${headerA}`, `+++ ${headerB}`];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const aCount = slice.filter((o) => o.kind !== '+').length;
    const bCount = slice.filter((o) => o.kind !== '-').length;
    const firstA = slice.find((o) => o.kind !== '+')?.aNo ?? (aCount === 0 ? 0 : 1);
    const firstB = slice.find((o) => o.kind !== '-')?.bNo ?? (bCount === 0 ? 0 : 1);
    lines.push(`@@ -${firstA},${aCount} +${firstB},${bCount} @@`);
    for (const op of slice) {
      lines.push(`${op.kind}${op.line}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function isLikelyText(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function rebuildChangesDiffArtifact(runDir: string, manifest: RunFileJournalManifest): void {
  const parts: string[] = [];
  let totalBytes = 0;
  for (const entry of Object.values(manifest.entries).sort((a, b) => a.path.localeCompare(b.path))) {
    const target = resolveSafeWorkspaceTarget(manifest.workspaceRoot, entry.path);
    let beforeBuf: Buffer | null = null;
    if (entry.existed && entry.snapshotFile) {
      const snapAbs = path.join(snapshotsDirOf(runDir), entry.snapshotFile);
      if (fs.existsSync(snapAbs)) beforeBuf = fs.readFileSync(snapAbs);
    }
    let afterBuf: Buffer | null = null;
    if (target.ok && fs.existsSync(target.absPath)) {
      try {
        const st = fs.statSync(target.absPath);
        if (st.isFile() && st.size <= MAX_FILE_SNAPSHOT_BYTES) {
          afterBuf = fs.readFileSync(target.absPath);
        }
      } catch {
        // ignore
      }
    }
    if ((beforeBuf && !isLikelyText(beforeBuf)) || (afterBuf && !isLikelyText(afterBuf))) {
      parts.push(`--- ${entry.existed ? `a/${entry.path}` : '/dev/null'}\n+++ ${afterBuf ? `b/${entry.path}` : '/dev/null'}\nBinary file ${entry.path} changed\n`);
      continue;
    }
    const diff = computeUnifiedDiff(
      entry.path,
      beforeBuf === null ? null : beforeBuf.toString('utf8'),
      afterBuf === null ? null : afterBuf.toString('utf8'),
    );
    if (!diff) continue;
    const diffBytes = Buffer.byteLength(diff, 'utf8');
    if (totalBytes + diffBytes > MAX_CHANGES_DIFF_BYTES) {
      parts.push(`\n# ... diff truncated at ${Math.round(MAX_CHANGES_DIFF_BYTES / 1024)} KB ...\n`);
      break;
    }
    parts.push(diff);
    totalBytes += diffBytes;
  }
  const combined = parts.join('\n');
  if (!combined.trim()) return;
  const artifactsDir = path.join(runDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.writeFileSync(path.join(artifactsDir, 'changes.diff'), combined, 'utf8');
}

export function captureBeforeFileMutation(params: {
  runDir: string;
  workspaceRoot: string;
  relativePath: string;
}): void {
  const target = resolveSafeWorkspaceTarget(params.workspaceRoot, params.relativePath);
  if (!target.ok) return;

  const realRoot = fs.realpathSync(params.workspaceRoot);
  const manifest: RunFileJournalManifest = loadManifest(params.runDir) ?? {
    version: 1,
    workspaceRoot: realRoot,
    totalSnapshotBytes: 0,
    rolledBackAt: null,
    entries: {},
  };

  // Preserve the earliest pre-run snapshot for this path
  if (manifest.entries[target.relPath]) return;

  const now = new Date().toISOString();
  let existed = false;
  let rollbackable = true;
  let reason: string | undefined;
  let snapshotFile: string | undefined;
  let beforeSha256: string | null = null;
  let beforeSizeBytes = 0;

  if (fs.existsSync(target.absPath)) {
    const lst = fs.lstatSync(target.absPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return;
    existed = true;
    beforeSizeBytes = lst.size;
    if (lst.size > MAX_FILE_SNAPSHOT_BYTES || manifest.totalSnapshotBytes + lst.size > MAX_TOTAL_SNAPSHOT_BYTES) {
      rollbackable = false;
      reason = 'exceeds_snapshot_limit';
    } else {
      const buf = fs.readFileSync(target.absPath);
      beforeSha256 = sha256Buffer(buf);
      const snapName = `${Object.keys(manifest.entries).length + 1}-${crypto.createHash('sha256').update(target.relPath).digest('hex').slice(0, 12)}.snap`;
      const snapsDir = snapshotsDirOf(params.runDir);
      fs.mkdirSync(snapsDir, { recursive: true });
      fs.writeFileSync(path.join(snapsDir, snapName), buf);
      snapshotFile = snapName;
      manifest.totalSnapshotBytes += buf.byteLength;
    }
  }

  manifest.entries[target.relPath] = {
    path: target.relPath,
    existed,
    rollbackable,
    ...(reason ? { reason } : {}),
    ...(snapshotFile ? { snapshotFile } : {}),
    beforeSha256,
    beforeSizeBytes,
    afterRecorded: false,
    afterExisted: existed,
    afterSha256: null,
    afterSizeBytes: 0,
    capturedAt: now,
    updatedAt: now,
  };
  saveManifest(params.runDir, manifest);
}

export function discardUncommittedJournal(runDir: string): void {
  const manifest = loadManifest(runDir);
  if (!manifest) return;
  const hasCommitted = Object.values(manifest.entries).some((e) => e.afterRecorded !== false);
  if (!hasCommitted) {
    try {
      fs.rmSync(journalDirOf(runDir), { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

export function recordAfterFileMutation(params: {
  runDir: string;
  workspaceRoot: string;
  relativePath: string;
}): void {
  const target = resolveSafeWorkspaceTarget(params.workspaceRoot, params.relativePath);
  if (!target.ok) return;
  const manifest = loadManifest(params.runDir);
  if (!manifest) return;
  const entry = manifest.entries[target.relPath];
  if (!entry) return;

  entry.afterRecorded = true;
  if (fs.existsSync(target.absPath)) {
    const lst = fs.lstatSync(target.absPath);
    entry.afterExisted = true;
    if (lst.isFile() && !lst.isSymbolicLink() && lst.size <= MAX_FILE_SNAPSHOT_BYTES) {
      const buf = fs.readFileSync(target.absPath);
      entry.afterSha256 = sha256Buffer(buf);
      entry.afterSizeBytes = buf.byteLength;
    } else {
      entry.afterSha256 = null;
      entry.afterSizeBytes = lst.size;
    }
  } else {
    entry.afterExisted = false;
    entry.afterSha256 = null;
    entry.afterSizeBytes = 0;
  }
  entry.updatedAt = new Date().toISOString();
  saveManifest(params.runDir, manifest);
  rebuildChangesDiffArtifact(params.runDir, manifest);
}

export function readRunJournalChangedFiles(runDir: string): string[] {
  const manifest = loadManifest(runDir);
  if (!manifest) return [];
  return Object.keys(manifest.entries).sort();
}

export function previewRunRollback(runDir: string): RunRollbackPreview {
  const manifest = loadManifest(runDir);
  const diffPath = path.join(runDir, 'artifacts', 'changes.diff');
  if (!manifest || Object.keys(manifest.entries).length === 0) {
    return {
      available: false,
      already_rolled_back: false,
      rolled_back_at: null,
      workspace_root: manifest?.workspaceRoot ?? null,
      diff_available: fs.existsSync(diffPath),
      changed_files: [],
      conflict_count: 0,
      files: [],
    };
  }

  const committedEntries = Object.values(manifest.entries)
    .filter((e) => e.afterRecorded !== false)
    .sort((a, b) => a.path.localeCompare(b.path));
  if (committedEntries.length === 0) {
    return {
      available: false,
      already_rolled_back: false,
      rolled_back_at: null,
      workspace_root: manifest.workspaceRoot,
      diff_available: fs.existsSync(diffPath),
      changed_files: [],
      conflict_count: 0,
      files: [],
    };
  }

  const files: RunRollbackFilePreview[] = [];
  let conflictCount = 0;
  for (const entry of committedEntries) {
    const action: 'restore' | 'delete' = entry.existed ? 'restore' : 'delete';
    const target = resolveSafeWorkspaceTarget(manifest.workspaceRoot, entry.path);
    if (!target.ok) {
      conflictCount += 1;
      files.push({
        path: entry.path,
        action,
        rollbackable: false,
        conflict: true,
        current_state: 'unsafe_path',
        reason: target.reason,
      });
      continue;
    }
    if (!entry.rollbackable) {
      files.push({
        path: entry.path,
        action,
        rollbackable: false,
        conflict: false,
        current_state: fs.existsSync(target.absPath) ? 'matches_after' : 'missing',
        reason: entry.reason ?? 'not_rollbackable',
      });
      continue;
    }

    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(target.absPath);
    } catch {
      const conflict = entry.afterSha256 !== null;
      if (conflict) conflictCount += 1;
      files.push({
        path: entry.path,
        action,
        rollbackable: true,
        conflict,
        current_state: 'missing',
        ...(conflict ? { reason: 'file_missing_since_task' } : {}),
      });
      continue;
    }

    if (!lst.isFile() || lst.isSymbolicLink()) {
      conflictCount += 1;
      files.push({
        path: entry.path,
        action,
        rollbackable: false,
        conflict: true,
        current_state: 'modified_externally',
        reason: 'not_regular_file',
      });
      continue;
    }

    if (lst.size > MAX_FILE_SNAPSHOT_BYTES) {
      conflictCount += 1;
      files.push({
        path: entry.path,
        action,
        rollbackable: true,
        conflict: true,
        current_state: 'modified_externally',
        reason: 'exceeds_snapshot_limit',
      });
      continue;
    }

    if (entry.afterExisted === false) {
      conflictCount += 1;
      files.push({
        path: entry.path,
        action,
        rollbackable: true,
        conflict: true,
        current_state: 'modified_externally',
        reason: 'file_recreated_after_delete',
      });
      continue;
    }

    const buf = fs.readFileSync(target.absPath);
    const curSha = sha256Buffer(buf);
    const conflict = entry.afterSha256 !== null && curSha !== entry.afterSha256;
    if (conflict) conflictCount += 1;
    files.push({
      path: entry.path,
      action,
      rollbackable: true,
      conflict,
      current_state: conflict ? 'modified_externally' : 'matches_after',
      ...(conflict ? { reason: 'file_modified_after_task' } : {}),
    });
  }

  return {
    available: files.some((f) => f.rollbackable),
    already_rolled_back: Boolean(manifest.rolledBackAt),
    rolled_back_at: manifest.rolledBackAt,
    workspace_root: manifest.workspaceRoot,
    diff_available: fs.existsSync(diffPath),
    changed_files: files.map((f) => f.path),
    conflict_count: conflictCount,
    files,
  };
}

export function executeRunRollback(
  runDir: string,
  options: { force?: boolean } = {},
): RunRollbackResult {
  const manifest = loadManifest(runDir);
  if (!manifest || Object.keys(manifest.entries).length === 0) {
    throw new PolicyViolationError('rollback_unavailable', 'No rollback journal exists for this task.');
  }
  if (manifest.rolledBackAt && !options.force) {
    throw new PolicyViolationError('already_rolled_back', `Task changes were already rolled back at ${manifest.rolledBackAt}.`);
  }

  const preview = previewRunRollback(runDir);
  if (preview.conflict_count > 0 && !options.force) {
    const conflicted = preview.files.filter((f) => f.conflict).map((f) => f.path);
    throw new PolicyViolationError(
      'rollback_conflict',
      `Refusing rollback because ${conflicted.length} file(s) changed after this task completed: ${conflicted.join(', ')}. Retry with force=true to overwrite.`,
    );
  }

  const restored: string[] = [];
  const deleted: string[] = [];
  const skipped: string[] = [];

  const committedEntries = Object.values(manifest.entries)
    .filter((e) => e.afterRecorded !== false)
    .sort((a, b) => a.path.localeCompare(b.path));
  if (committedEntries.length === 0) {
    throw new PolicyViolationError('rollback_unavailable', 'No committed file mutations exist to roll back for this task.');
  }

  for (const entry of committedEntries) {
    if (!entry.rollbackable) {
      skipped.push(entry.path);
      continue;
    }
    const target = resolveSafeWorkspaceTarget(manifest.workspaceRoot, entry.path);
    if (!target.ok) {
      throw new PolicyViolationError('rollback_unsafe_path', `Refusing unsafe rollback path '${entry.path}': ${target.reason}`);
    }
    if (entry.existed) {
      if (!entry.snapshotFile) {
        skipped.push(entry.path);
        continue;
      }
      const snapAbs = path.join(snapshotsDirOf(runDir), entry.snapshotFile);
      if (!fs.existsSync(snapAbs)) {
        skipped.push(entry.path);
        continue;
      }
      if (fs.existsSync(target.absPath)) {
        const curStat = fs.lstatSync(target.absPath);
        if (!curStat.isFile() || curStat.isSymbolicLink()) {
          throw new PolicyViolationError('rollback_unsafe_path', `Refusing to overwrite non-file path '${entry.path}'`);
        }
      }
      fs.mkdirSync(path.dirname(target.absPath), { recursive: true });
      fs.writeFileSync(target.absPath, fs.readFileSync(snapAbs));
      restored.push(entry.path);
    } else {
      if (fs.existsSync(target.absPath)) {
        const curStat = fs.lstatSync(target.absPath);
        if (!curStat.isFile() || curStat.isSymbolicLink()) {
          throw new PolicyViolationError('rollback_unsafe_path', `Refusing to unlink non-file path '${entry.path}'`);
        }
        fs.unlinkSync(target.absPath);
        deleted.push(entry.path);
      } else {
        skipped.push(entry.path);
      }
    }
  }

  const rolledBackAt = new Date().toISOString();
  manifest.rolledBackAt = rolledBackAt;
  saveManifest(runDir, manifest);
  return { ok: true, restored, deleted, skipped, rolled_back_at: rolledBackAt };
}
