import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { METRIC_DEFINITIONS, stableMetricSubjectId, validateMetricSample } from '../metrics.js';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import type { ArtifactEntry, TaskRecord } from '../types.js';

const COPY_ON_WRITE_MIN_SIZE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_ARTIFACT_REDACTION_READ_BYTES = 64 * 1024 * 1024;
const MAX_EVENT_MIRROR_REBUILD_BYTES = 64 * 1024 * 1024;

export interface EventMirrorRepairReport {
  checked: number;
  repaired: number;
  failed: number;
}

export interface ArtifactChunk {
  name: string;
  mimeType: string;
  totalBytes: number;
  offset: number;
  returnedBytes: number;
  eof: boolean;
  content: string;
}

const TEXT_ARTIFACT_EXTENSIONS = new Set([
  '.txt', '.md', '.log', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.csv', '.tsv',
  '.env', '.pem', '.key', '.conf', '.ini', '.properties', '.toml', '.cfg', '.sh',
  '.bash', '.py', '.js', '.ts',
]);

function isRedactableArtifactMime(mimeType: string): boolean {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return normalized.startsWith('text/') || normalized === 'application/json' ||
    normalized.endsWith('+json') || normalized.endsWith('+xml') ||
    ['application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml',
      'application/x-www-form-urlencoded'].includes(normalized);
}

function copyFileWithCopyOnWriteFallback(sourcePath: string, destinationPath: string): void {
  // macOS's cp -c uses clonefile(2); Node's FICLONE flag currently returns
  // ENOSYS on supported APFS volumes, so use the native utility there.
  if (process.platform === 'darwin') {
    const sourceSize = fs.statSync(sourcePath).size;
    if (sourceSize < COPY_ON_WRITE_MIN_SIZE_BYTES) {
      // For small files, cp process startup costs more than the byte copy.
      fs.copyFileSync(sourcePath, destinationPath);
      return;
    }

    let destinationExists = false;
    try {
      fs.lstatSync(destinationPath);
      destinationExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    // The first export is the common case. For an existing target, retain the
    // established overwrite path rather than unlinking/replacing it via cp.
    if (!destinationExists) {
      try {
        execFileSync('/bin/cp', ['-c', sourcePath, destinationPath], {
          stdio: 'ignore',
        });
        return;
      } catch {
        // Unsupported filesystem, permissions, sandbox policy, or cp error:
        // fall through to Node's normal-compatible copy operation.
      }
    }
  }

  // Reflink where the runtime/filesystem supports it; Node falls back to a
  // byte copy otherwise, keeping destination path and edit isolation intact.
  fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_FICLONE ?? 0);
}

export interface ArtifactStoreOptions {
  runsDir: string;
  outputsDir: string;
  conversationsDir: string;
  eventMirrorMaxFileBytes: number;
  eventMirrorRotateCount: number;
  eventMirrorCompress: boolean;
  getTask: (runId: string) => TaskRecord | null;
  appendEvent: (
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { mirror?: boolean; source?: 'hub' | 'worker' | 'agent' },
  ) => void;
  appendMetricSamples: (values: readonly unknown[]) => unknown;
}

export class ArtifactStore {
  private readonly db: DatabaseSync;
  public readonly runsDir: string;
  public readonly outputsDir: string;
  public readonly conversationsDir: string;
  public readonly eventMirrorMaxFileBytes: number;
  private readonly eventMirrorRotateCount: number;
  private readonly eventMirrorCompress: boolean;
  private readonly getTaskFn: ArtifactStoreOptions['getTask'];
  private readonly appendEventFn: ArtifactStoreOptions['appendEvent'];
  private readonly appendMetricSamplesFn: ArtifactStoreOptions['appendMetricSamples'];

  constructor(db: DatabaseSync, options: ArtifactStoreOptions) {
    this.db = db;
    this.runsDir = options.runsDir;
    this.outputsDir = options.outputsDir;
    this.conversationsDir = options.conversationsDir;
    this.eventMirrorMaxFileBytes = options.eventMirrorMaxFileBytes;
    this.eventMirrorRotateCount = options.eventMirrorRotateCount;
    this.eventMirrorCompress = options.eventMirrorCompress;
    this.getTaskFn = options.getTask;
    this.appendEventFn = options.appendEvent;
    this.appendMetricSamplesFn = options.appendMetricSamples;
  }

  public getRunDir(runId: string): string {
    return path.join(this.runsDir, runId);
  }

  public getArtifactsDir(runId: string): string {
    return path.join(this.runsDir, runId, 'artifacts');
  }

  private getDateBucket(isoTimestamp?: string | null): string {
    const raw = (isoTimestamp ?? new Date().toISOString()).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : new Date().toISOString().slice(0, 10);
  }

  public getConversationLogPath(runId: string, createdAt?: string | null): string {
    return path.join(this.conversationsDir, this.getDateBucket(createdAt), `${runId}.md`);
  }

  public getOutputMirrorPath(runId: string, artifactName: string, createdAt?: string | null): string {
    const safeName = path.basename(artifactName);
    return path.join(this.outputsDir, this.getDateBucket(createdAt), `${runId}_${safeName}`);
  }

  public getExportedOutputFiles(task: TaskRecord): string[] {
    const artifacts: ArtifactEntry[] = task.artifactsJson
      ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
      : [];
    const out: string[] = [];
    for (const art of artifacts) {
      const mirrored = this.getOutputMirrorPath(task.runId, art.name, task.createdAt);
      if (fs.existsSync(mirrored)) {
        out.push(mirrored);
      }
    }
    return out;
  }

  public exportTaskOutputsAndConversation(task: TaskRecord): void {
    try {
      const dateBucket = this.getDateBucket(task.createdAt);
      const dayOutputsDir = path.join(this.outputsDir, dateBucket);
      const dayConvDir = path.join(this.conversationsDir, dateBucket);
      fs.mkdirSync(dayOutputsDir, { recursive: true });
      fs.mkdirSync(dayConvDir, { recursive: true });

      const artifacts: ArtifactEntry[] = task.artifactsJson
        ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
        : [];
      const exportedPaths: Array<{ name: string; path: string; sizeBytes: number }> = [];

      for (const art of artifacts) {
        const src = path.join(this.getRunDir(task.runId), art.relativePath);
        if (!fs.existsSync(src)) continue;
        const dst = this.getOutputMirrorPath(task.runId, art.name, task.createdAt);
        copyFileWithCopyOnWriteFallback(src, dst);
        exportedPaths.push({ name: art.name, path: dst, sizeBytes: art.sizeBytes });
      }

      const convPath = this.getConversationLogPath(task.runId, task.createdAt);
      const resultObj = task.resultJson
        ? (JSON.parse(task.resultJson) as Record<string, unknown>)
        : null;
      const mdLines = [
        `# KestrelDock Task & Conversation Record`,
        '',
        `- **Run ID**: \`${task.runId}\``,
        `- **Role**: \`${task.role}\``,
        `- **Status**: \`${task.status}\``,
        `- **Created**: ${task.createdAt}`,
        ...(task.finishedAt ? [`- **Finished**: ${task.finishedAt}`] : []),
        `- **Workspace**: \`${task.sourceWorkspace}\``,
        `- **Run Folder**: \`${this.getRunDir(task.runId)}\``,
        '',
        `## User Prompt / Task`,
        '',
        task.task,
        '',
        `## Summary`,
        '',
        task.summary ?? (task.errorMessage ? `Error (${task.errorCode ?? 'error'}): ${task.errorMessage}` : '(no summary)'),
        '',
        `## Output Files (Quick Access in ~/.kestreldock/outputs)`,
        '',
        ...(exportedPaths.length > 0
          ? exportedPaths.map(
              (f) => `- **${f.name}** (${f.sizeBytes} bytes): \`${f.path}\``,
            )
          : ['- (no output artifacts produced)']),
      ];

      if (resultObj) {
        const preview = JSON.stringify(resultObj, null, 2);
        mdLines.push(
          '',
          `## Result Payload`,
          '',
          '```json',
          preview.length > 16000 ? `${preview.slice(0, 16000)}\n... [truncated]` : preview,
          '```',
        );
      }

      fs.writeFileSync(convPath, `${mdLines.join('\n')}\n`, 'utf8');
    } catch {
      // Best-effort mirror so task completion is never broken by filesystem edge cases
    }
  }

  public ensureRunDirs(runId: string): { runDir: string; artifactsDir: string } {
    const runDir = this.getRunDir(runId);
    const artifactsDir = this.getArtifactsDir(runId);
    fs.mkdirSync(artifactsDir, { recursive: true });
    return { runDir, artifactsDir };
  }

  public rotateEventMirror(runDir: string, mirrorPath: string): void {
    const activeStat = fs.lstatSync(mirrorPath);
    if (activeStat.isSymbolicLink() || !activeStat.isFile()) {
      throw new Error('Event mirror path must be a regular file');
    }
    if (activeStat.size === 0) return;

    const archivePattern = /^events\.jsonl\.\d{8}T\d{9}Z-[a-f0-9-]{36}(?:\.gz)?$/;
    const archiveNames = fs.readdirSync(runDir)
      .filter((name) => archivePattern.test(name))
      .sort();
    for (const name of archiveNames) {
      const stat = fs.lstatSync(path.join(runDir, name));
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('Event archive path must be a regular file: ' + name);
      }
      // Opening each archive catches permission/lock failures before any archive
      // is removed. On platforms with mandatory file locks, open also fails.
      const fd = fs.openSync(path.join(runDir, name), 'r');
      fs.closeSync(fd);
    }

    if (this.eventMirrorRotateCount === 0) {
      fs.truncateSync(mirrorPath, 0);
      return;
    }

    const raw = fs.readFileSync(mirrorPath);
    const compressed = this.eventMirrorCompress ? gzipSync(raw) : null;
    // Compression is preferred, but the configured file-size cap is absolute:
    // small or incompressible segments fall back to plain JSONL when gzip adds
    // framing overhead or otherwise produces a larger archive.
    const useCompression = compressed !== null
      && compressed.length <= this.eventMirrorMaxFileBytes;
    const archiveData = useCompression ? compressed : raw;
    const stamp = new Date().toISOString().replace(/[^0-9TZ]/g, '');
    const archiveName = 'events.jsonl.' + stamp + '-' + randomUUID()
      + (useCompression ? '.gz' : '');
    const archivePath = path.join(runDir, archiveName);
    const temporaryPath = path.join(runDir, '.events-jsonl-' + randomUUID() + '.tmp');
    let archiveCreated = false;
    let temporaryCreated = false;
    try {
      const fd = fs.openSync(temporaryPath, 'wx', 0o600);
      temporaryCreated = true;
      try {
        fs.writeFileSync(fd, archiveData);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      fs.renameSync(temporaryPath, archivePath);
      temporaryCreated = false;
      archiveCreated = true;
      const dirFd = fs.openSync(runDir, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      const retained = [...archiveNames, archiveName].sort();
      while (retained.length > this.eventMirrorRotateCount) {
        const oldest = retained.shift()!;
        const oldestPath = path.join(runDir, oldest);
        const oldestStat = fs.lstatSync(oldestPath);
        if (oldestStat.isSymbolicLink() || !oldestStat.isFile()) {
          throw new Error('Event archive path must be a regular file: ' + oldest);
        }
        fs.unlinkSync(oldestPath);
      }
      fs.truncateSync(mirrorPath, 0);
    } catch (error) {
      if (temporaryCreated) {
        try { fs.unlinkSync(temporaryPath); } catch { /* best-effort temp cleanup */ }
      }
      // Do not rotate/truncate the active mirror if archive retention cannot
      // be maintained. The canonical SQLite event remains committed.
      if (archiveCreated) {
        try { fs.unlinkSync(archivePath); } catch { /* retain evidence if rollback is blocked */ }
      }
      throw error;
    }
  }

  public reconcileEventMirrorForRun(runId: string): boolean {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(runId)) {
      throw new Error('Unsafe run ID in event journal');
    }
    const runsRoot = path.resolve(this.runsDir);
    const runDir = this.getRunDir(runId);
    const relative = path.relative(runsRoot, path.resolve(runDir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Event mirror path escapes the runs directory');
    }
    if (fs.existsSync(runDir)) {
      const stat = fs.lstatSync(runDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Event mirror directory is not a real directory');
      }
    } else {
      fs.mkdirSync(runDir, { recursive: true });
    }
    const realRoot = fs.realpathSync(this.runsDir);
    const realRunDir = fs.realpathSync(runDir);
    const realRelative = path.relative(realRoot, realRunDir);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      throw new Error('Event mirror real path escapes the runs directory');
    }
    const rows = this.db.prepare(
      'SELECT ts, event_type, payload_json FROM task_events WHERE run_id = ? ORDER BY id ASC',
    ).all(runId) as unknown as Array<{ ts: string; event_type: string; payload_json: string }>;
    const lines = rows.map((event) => {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      return JSON.stringify({ ts: event.ts, event: event.event_type, ...payload });
    });
    const fullContentBytes = lines.reduce(
      (sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1,
      0,
    );
    if (fullContentBytes > MAX_EVENT_MIRROR_REBUILD_BYTES) {
      throw new Error('Event mirror exceeds the safe rebuild size limit');
    }

    // The SQLite journal remains complete and authoritative. Rebuild only the
    // newest whole JSONL records that fit the bounded active mirror segment.
    const retainedLines: string[] = [];
    let retainedBytes = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (lineBytes > this.eventMirrorMaxFileBytes) continue;
      if (retainedBytes + lineBytes > this.eventMirrorMaxFileBytes) break;
      retainedLines.push(line);
      retainedBytes += lineBytes;
    }
    const content = retainedLines.reverse().join('\n')
      + (retainedLines.length > 0 ? '\n' : '');
    const mirrorPath = path.join(runDir, 'events.jsonl');
    let current: string | null = null;
    try {
      const mirrorStat = fs.lstatSync(mirrorPath);
      if (!mirrorStat.isSymbolicLink() && mirrorStat.isFile()) current = fs.readFileSync(mirrorPath, 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (current === content) return false;
    const temporaryPath = path.join(runDir, `.events.jsonl.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temporaryPath, mirrorPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* best-effort cleanup */ }
      throw error;
    }
    return true;
  }

  /** Rebuild best-effort JSONL mirrors from the canonical SQLite event journal. */
  public reconcileEventMirrors(): EventMirrorRepairReport {
    const report: EventMirrorRepairReport = { checked: 0, repaired: 0, failed: 0 };
    const runs = this.db.prepare(
      'SELECT DISTINCT run_id FROM task_events ORDER BY run_id ASC',
    ).all() as unknown as Array<{ run_id: string }>;
    for (const row of runs) {
      report.checked += 1;
      try {
        if (this.reconcileEventMirrorForRun(row.run_id)) report.repaired += 1;
      } catch {
        report.failed += 1;
      }
    }
    return report;
  }

  public async writeArtifact(
    runId: string,
    name: string,
    content: string | Buffer,
    mimeType = 'text/plain; charset=utf-8',
  ): Promise<ArtifactEntry> {
    const safeName = path.basename(name);
    if (!safeName || safeName === '.' || safeName === '..') {
      throw new Error(`Invalid artifact name: ${name}`);
    }
    const { artifactsDir } = this.ensureRunDirs(runId);
    const fullPath = path.join(artifactsDir, safeName);
    const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const isTextMime = normalizedMime.startsWith('text/') || normalizedMime === 'application/json' || normalizedMime.endsWith('+json') || normalizedMime.endsWith('+xml') || ['application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml', 'application/x-www-form-urlencoded'].includes(normalizedMime);
    const shouldRedact = typeof content === 'string' || isTextMime;
    const textContent = typeof content === 'string' ? content : content.toString('utf8');
    const isJsonMime = normalizedMime === 'application/json' || normalizedMime.endsWith('+json');
    const safeContent = !shouldRedact
      ? content
      : isJsonMime ? redactSensitiveJson(textContent) : redactSensitiveText(textContent);
    const buf = typeof safeContent === 'string' ? Buffer.from(safeContent, 'utf8') : safeContent;
    await fsp.writeFile(fullPath, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const artifact: ArtifactEntry = {
      name: safeName,
      relativePath: path.join('artifacts', safeName),
      mimeType,
      sizeBytes: buf.byteLength,
      sha256,
    };
    // Artifact writes performed by adapters are first-class trace events. Only
    // bounded metadata is recorded; artifact bytes/content never enter the journal.
    const task = this.getTaskFn(runId);
    if (task) {
      this.appendEventFn(runId, 'artifact_written', {
        name: artifact.name,
        relativePath: artifact.relativePath,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        sha256: artifact.sha256,
      }, { source: 'worker' });
      const audit = task.auditContext;
      const subjectId = stableMetricSubjectId('artifact', `${runId}:${artifact.name}`);
      const context = {
        runId,
        ...(audit?.traceId ? { traceId: audit.traceId } : {}),
        ...(audit?.parentRunId ? { parentRunId: audit.parentRunId } : {}),
        ...(audit?.workflowId ? { workflowId: audit.workflowId } : {}),
        ...(audit?.workflowNodeId ? { workflowNodeId: audit.workflowNodeId } : {}),
        ...(audit?.agentId ? { agentId: audit.agentId } : {}),
        ...(task.role ? { roleId: task.role } : {}),
      };
      const sampledAt = new Date().toISOString();
      const samples = (['artifact.write_count', 'artifact.size_bytes'] as const).flatMap((name) => {
        const definition = METRIC_DEFINITIONS[name];
        const sample = validateMetricSample({
          schemaVersion: 1,
          name,
          kind: definition.kind,
          value: name === 'artifact.write_count' ? 1 : artifact.sizeBytes,
          unit: definition.unit,
          subject: { kind: 'artifact', id: subjectId },
          sampledAt,
          source: 'artifact_store',
          confidence: 'measured',
          attribution: 'direct',
          context,
        });
        return sample ? [sample] : [];
      });
      try { this.appendMetricSamplesFn(samples); } catch { /* telemetry must not change artifact write outcome */ }
    }
    return artifact;
  }

  public async readArtifactChunk(
    runId: string,
    artifactName: string,
    offset = 0,
    maxBytes = 32768,
  ): Promise<ArtifactChunk> {
    const runDir = path.resolve(this.getRunDir(runId));
    let targetPath: string;
    let mimeType = 'text/plain; charset=utf-8';

    // Support top-level well-known run files (`worker.log`, `events.jsonl`, `result.json`, `request.json`)
    // as well as named files inside `artifacts/`.
    if (!artifactName || artifactName.includes('\0') || artifactName.includes('\\')) {
      throw new Error(`Invalid artifact name: ${artifactName}`);
    }
    const safeBase = path.basename(artifactName);
    if (!safeBase || safeBase !== artifactName || safeBase === '.' || safeBase === '..') {
      throw new Error(`Artifact path escapes run directory: ${artifactName}`);
    }
    const topLevelFiles = new Set(['worker.log', 'events.jsonl', 'result.json', 'request.json']);
    const isTopLevel = topLevelFiles.has(safeBase);
    if (isTopLevel) {
      targetPath = path.resolve(runDir, safeBase);
      if (safeBase.endsWith('.json')) mimeType = 'application/json';
    } else {
      targetPath = path.resolve(runDir, 'artifacts', safeBase);
    }

    if (!targetPath.startsWith(runDir + path.sep)) {
      throw new Error(`Artifact path escapes run directory: ${artifactName}`);
    }

    // BUG-130: Refuse symlinks and verify resolved realpath stays strictly inside runDir (or runDir/artifacts).
    const lstat = await fsp.lstat(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error(`Artifact is not a regular file: ${artifactName}`);
    }
    const expectedParentReal = await fsp.realpath(isTopLevel ? runDir : path.resolve(runDir, 'artifacts'));
    const realTargetPath = await fsp.realpath(targetPath);
    if (!realTargetPath.startsWith(expectedParentReal + path.sep)) {
      throw new Error(`Artifact path escapes run directory: ${artifactName}`);
    }
    targetPath = realTargetPath;

    // Recover the original artifact MIME type when available. Older runs may have
    // been written before writeArtifact() started redacting their text payloads.
    if (!topLevelFiles.has(safeBase)) {
      try {
        const artifactsJson = this.getTaskFn(runId)?.artifactsJson;
        const entries = artifactsJson ? JSON.parse(artifactsJson) as unknown : [];
        if (Array.isArray(entries)) {
          const metadata = entries.find((entry) =>
            entry && typeof entry === 'object' &&
            ((entry as Record<string, unknown>)['name'] === safeBase ||
              (entry as Record<string, unknown>)['relativePath'] === path.join('artifacts', safeBase)),
          ) as Record<string, unknown> | undefined;
          if (typeof metadata?.['mimeType'] === 'string') mimeType = metadata['mimeType'];
        }
      } catch {
        // Fall back to conservative extension/top-level detection for legacy metadata.
      }
    }

    const stat = await fsp.stat(targetPath);
    const extension = path.extname(safeBase).toLowerCase();
    const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const isJson = normalizedMime === 'application/json' || normalizedMime.endsWith('+json') || extension === '.json';
    const shouldRedact = topLevelFiles.has(safeBase) || TEXT_ARTIFACT_EXTENSIONS.has(extension) ||
      isRedactableArtifactMime(mimeType);

    if (shouldRedact) {
      if (stat.size > MAX_TEXT_ARTIFACT_REDACTION_READ_BYTES) {
        throw new Error(
          `Text artifact '${safeBase}' exceeds the safe redaction read limit; refusing to return unsanitized content`,
        );
      }
      const raw = await fsp.readFile(targetPath);
      const source = raw.toString('utf8');
      const safeText = isJson ? redactSensitiveJson(source) : redactSensitiveText(source);
      const safeBuffer = Buffer.from(safeText, 'utf8');
      const safeOffset = Math.max(0, Math.min(offset, safeBuffer.byteLength));
      const safeLength = Math.max(0, Math.min(maxBytes, safeBuffer.byteLength - safeOffset));
      const chunk = safeBuffer.subarray(safeOffset, safeOffset + safeLength);
      return {
        name: safeBase,
        mimeType,
        totalBytes: safeBuffer.byteLength,
        offset: safeOffset,
        returnedBytes: chunk.byteLength,
        eof: safeOffset + chunk.byteLength >= safeBuffer.byteLength,
        content: chunk.toString('utf8'),
      };
    }

    // Binary artifacts retain bounded range reads without UTF-8 conversion.
    const safeOffset = Math.max(0, Math.min(offset, stat.size));
    const safeLength = Math.max(1, Math.min(maxBytes, stat.size - safeOffset));
    if (stat.size === 0 || safeOffset >= stat.size) {
      return {
        name: safeBase,
        mimeType,
        totalBytes: stat.size,
        offset: safeOffset,
        returnedBytes: 0,
        eof: true,
        content: '',
      };
    }

    const fh = await fsp.open(targetPath, 'r');
    try {
      const buf = Buffer.alloc(safeLength);
      const { bytesRead } = await fh.read(buf, 0, safeLength, safeOffset);
      return {
        name: safeBase,
        mimeType,
        totalBytes: stat.size,
        offset: safeOffset,
        returnedBytes: bytesRead,
        eof: safeOffset + bytesRead >= stat.size,
        content: buf.subarray(0, bytesRead).toString('utf8'),
      };
    } finally {
      await fh.close();
    }
  }
}
