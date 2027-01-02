import fs from 'node:fs';
import path from 'node:path';
import type { TaskRecord } from './types.js';
import type { StateStore } from './state-store.js';
import type { AgentChatMessageRecord } from './store/team-repository.js';

export interface ChatFileAttachment {
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  source: 'artifact' | 'workspace';
  runId: string;
  relativePath?: string;
  artifactName?: string;
  downloadUrl: string;
  previewUrl?: string;
}

const SKIP_ARTIFACT_NAMES = new Set(['rag-context.md', 'fs-write.md', 'report.md']);
const PREVIEWABLE_EXTS = new Set([
  '.html', '.htm', '.txt', '.md', '.json', '.csv', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
]);

type StoreReader = Partial<Pick<StateStore, 'getTask' | 'listChildTasks'>>;

function safeGetTask(store: StoreReader, runId: string): TaskRecord | null {
  if (typeof store.getTask !== 'function') return null;
  try { return store.getTask(runId); } catch { return null; }
}

function safeListChildren(store: StoreReader, runId: string): TaskRecord[] {
  if (typeof store.listChildTasks !== 'function') return [];
  try { return store.listChildTasks(runId).slice(0, 8); } catch { return []; }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveSafeWorkspaceFileForDelivery(
  allowedWorkspaces: readonly string[],
  sourceWorkspace: string,
  rawPath: unknown,
):
  | { ok: true; absPath: string; workspaceRoot: string; relPath: string }
  | { ok: false; code: string; message: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > 1024 || rawPath.includes('\0')) {
    return { ok: false, code: 'invalid_path', message: 'Invalid file path' };
  }
  let wsReal: string;
  try {
    wsReal = fs.realpathSync(sourceWorkspace);
  } catch {
    return { ok: false, code: 'workspace_missing', message: 'Workspace directory not found' };
  }
  const inAllowed = (allowedWorkspaces ?? []).some((allowed) => {
    try {
      return isInside(fs.realpathSync(allowed), wsReal);
    } catch {
      return false;
    }
  });
  if ((allowedWorkspaces ?? []).length > 0 && !inAllowed) {
    return { ok: false, code: 'workspace_forbidden', message: 'Workspace is outside allowed workspaces' };
  }

  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(wsReal, rawPath);
  if (!isInside(wsReal, candidate) || candidate === wsReal) {
    return { ok: false, code: 'path_outside_workspace', message: 'Path must be inside the task workspace' };
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    return { ok: false, code: 'not_found', message: 'File not found' };
  }
  if (!isInside(wsReal, realFile) || realFile === wsReal) {
    return { ok: false, code: 'path_outside_workspace', message: 'Symlink escapes workspace boundary' };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(realFile);
  } catch {
    return { ok: false, code: 'not_found', message: 'File not found' };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'not_a_file', message: 'Target is not a regular file' };
  }
  return { ok: true, absPath: realFile, workspaceRoot: wsReal, relPath: path.relative(wsReal, realFile) };
}

function workspaceAttachment(runId: string, absPath: string, relPath: string, sizeBytes: number): ChatFileAttachment {
  const name = path.basename(relPath);
  const baseUrl = `/api/tasks/${encodeURIComponent(runId)}/workspace-file/download?path=${encodeURIComponent(relPath)}`;
  const ext = path.extname(name).toLowerCase();
  return {
    name,
    sizeBytes,
    source: 'workspace',
    runId,
    relativePath: relPath,
    downloadUrl: baseUrl,
    ...(PREVIEWABLE_EXTS.has(ext) ? { previewUrl: `${baseUrl}&inline=1` } : {}),
  };
}

export function buildTaskFileAttachments(task: TaskRecord): ChatFileAttachment[] {
  const out: ChatFileAttachment[] = [];
  const seenUrls = new Set<string>();
  const runEnc = encodeURIComponent(task.runId);

  if (task.artifactsJson) {
    try {
      const parsed = JSON.parse(task.artifactsJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed.slice(0, 20)) {
          if (!item || typeof item !== 'object') continue;
          const name = (item as { name?: unknown }).name;
          if (typeof name !== 'string' || !name.trim() || SKIP_ARTIFACT_NAMES.has(name)) continue;
          if (path.basename(name) !== name) continue;
          const downloadUrl = `/api/tasks/${runEnc}/artifacts/${encodeURIComponent(name)}/download`;
          if (seenUrls.has(downloadUrl)) continue;
          seenUrls.add(downloadUrl);
          const mimeType = typeof (item as { mimeType?: unknown }).mimeType === 'string'
            ? (item as { mimeType: string }).mimeType
            : undefined;
          const sizeBytes = typeof (item as { sizeBytes?: unknown }).sizeBytes === 'number'
            ? (item as { sizeBytes: number }).sizeBytes
            : undefined;
          out.push({
            name,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
            ...(mimeType ? { mimeType } : {}),
            source: 'artifact',
            runId: task.runId,
            artifactName: name,
            downloadUrl,
            ...(mimeType && mimeType.startsWith('image/') ? { previewUrl: `${downloadUrl}?inline=1` } : {}),
          });
        }
      }
    } catch { /* ignore malformed artifacts metadata */ }
  }

  const candidates = new Set<string>();
  const textCandidates = new Set<string>();
  const summaryTexts: string[] = [];
  if (typeof task.summary === 'string' && task.summary) summaryTexts.push(task.summary);
  if (task.resultJson) {
    try {
      const res = JSON.parse(task.resultJson) as Record<string, unknown>;
      const stats = res['stats'] && typeof res['stats'] === 'object' ? (res['stats'] as Record<string, unknown>) : null;
      if (typeof stats?.['path'] === 'string' && stats['path']) candidates.add(stats['path']);
      if (typeof res['path'] === 'string' && res['path'] && (res['ok'] !== false)) candidates.add(res['path']);
      for (const key of ['files', 'written', 'output_files']) {
        const arr = res[key];
        if (Array.isArray(arr)) {
          for (const v of arr.slice(0, 10)) if (typeof v === 'string' && v.trim()) candidates.add(v.trim());
        }
      }
      if (typeof res['summary'] === 'string' && res['summary']) summaryTexts.push(res['summary']);
    } catch { /* ignore malformed resultJson */ }
  }

  for (const text of summaryTexts) {
    for (const m of text.matchAll(/`([^`\n]{1,300})`/g)) {
      const v = m[1]?.trim();
      if (v) textCandidates.add(v);
    }
    for (const m of text.matchAll(/[\w.-]+\.(?:html?|pdf|json|csv|txt|md|py|js|ts|css|sh|xlsx|docx|pptx|zip|png|jpe?g|webp)/gi)) {
      if (m[0]) textCandidates.add(m[0]);
    }
  }
  for (const c of candidates) textCandidates.delete(c);
  const endRaw = task.finishedAt ?? task.updatedAt ?? task.createdAt;
  const taskEndMs = endRaw ? Date.parse(String(endRaw)) : NaN;

  let addedWs = 0;
  let scanned = 0;
  const seenRelPaths = new Set<string>();
  for (const [candidate, isTextDerived] of [
    ...[...candidates].map((c): [string, boolean] => [c, false]),
    ...[...textCandidates].map((c): [string, boolean] => [c, true]),
  ]) {
    if (addedWs >= 10 || scanned >= 40) break;
    scanned += 1;
    const resolved = resolveSafeWorkspaceFileForDelivery([task.sourceWorkspace], task.sourceWorkspace, candidate);
    if (!resolved.ok || seenRelPaths.has(resolved.relPath)) continue;
    const st = fs.statSync(resolved.absPath);
    if (isTextDerived && Number.isFinite(taskEndMs) && st.mtimeMs > taskEndMs + 2000) continue;
    seenRelPaths.add(resolved.relPath);
    const att = workspaceAttachment(task.runId, resolved.absPath, resolved.relPath, st.size);
    if (seenUrls.has(att.downloadUrl)) continue;
    seenUrls.add(att.downloadUrl);
    out.push(att);
    addedWs += 1;
  }
  return out;
}

export function collectTaskFilesWithChildren(store: StoreReader, task: TaskRecord): ChatFileAttachment[] {
  const all = [...buildTaskFileAttachments(task)];
  for (const child of safeListChildren(store, task.runId)) {
    all.push(...buildTaskFileAttachments(child));
  }
  const seen = new Set<string>();
  const out: ChatFileAttachment[] = [];
  for (const f of all) {
    if (seen.has(f.downloadUrl)) continue;
    seen.add(f.downloadUrl);
    out.push(f);
    if (out.length >= 20) break;
  }
  return out;
}

export function enrichChatMessageWithFiles(store: StoreReader, msg: AgentChatMessageRecord): AgentChatMessageRecord {
  if (msg.senderRole !== 'assistant') return msg;
  const existing = msg.metadata?.['files'];
  if (Array.isArray(existing) && existing.length > 0) return msg;
  const meta = msg.metadata ?? {};
  const found: ChatFileAttachment[] = [];
  const seen = new Set<string>();
  const seenTasks = new Set<string>();
  const seenRelPaths = new Set<string>();
  const msgCreatedMs = msg.createdAt ? Date.parse(String(msg.createdAt)) : NaN;
  const pushTask = (task: TaskRecord | null | undefined, isPrimary: boolean) => {
    if (!task || seenTasks.has(task.runId)) return;
    if (!isPrimary && Number.isFinite(msgCreatedMs)) {
      const childCreatedMs = task.createdAt ? Date.parse(String(task.createdAt)) : NaN;
      if (Number.isFinite(childCreatedMs) && childCreatedMs > msgCreatedMs) return;
    }
    seenTasks.add(task.runId);
    const list = buildTaskFileAttachments(task);
    for (const f of list) {
      if (seen.has(f.downloadUrl)) continue;
      if (f.source === 'workspace' && f.relativePath) {
        if (seenRelPaths.has(f.relativePath)) continue;
        seenRelPaths.add(f.relativePath);
      }
      seen.add(f.downloadUrl);
      found.push(f);
      if (found.length >= 20) return;
    }
  };

  if (typeof meta['taskRunId'] === 'string' && meta['taskRunId']) {
    const primary = safeGetTask(store, meta['taskRunId']);
    pushTask(primary, true);
    for (const child of safeListChildren(store, meta['taskRunId'])) pushTask(child, false);
  }
  const childRuns = meta['childRuns'];
  if (Array.isArray(childRuns)) {
    for (const c of childRuns.slice(0, 8)) {
      const rid = c && typeof c === 'object' ? (c as { run_id?: unknown }).run_id : undefined;
      if (typeof rid === 'string' && rid) pushTask(safeGetTask(store, rid), false);
    }
  }
  if (found.length === 0) return msg;
  return { ...msg, metadata: { ...meta, files: found } };
}

export function getWorkspaceFileResponseHeaders(fileName: string, inline: boolean): Record<string, string> {
  const ext = path.extname(fileName).toLowerCase();
  const asciiName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'download';
  const dispositionValue = (kind: 'inline' | 'attachment') =>
    `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
  const common: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };

  if (inline) {
    if (ext === '.html' || ext === '.htm') {
      return {
        ...common,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': dispositionValue('inline'),
        'Content-Security-Policy':
          "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:",
      };
    }
    if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp') {
      const mimeByExt: Record<string, string> = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
      };
      return {
        ...common,
        'Content-Type': mimeByExt[ext] ?? 'application/octet-stream',
        'Content-Disposition': dispositionValue('inline'),
        'Content-Security-Policy': "sandbox; default-src 'none'",
      };
    }
    if (ext === '.mp4' || ext === '.webm') {
      return {
        ...common,
        'Content-Type': ext === '.webm' ? 'video/webm' : 'video/mp4',
        'Content-Disposition': dispositionValue('inline'),
        'Content-Security-Policy': "sandbox; default-src 'none'",
      };
    }
    if (ext === '.pdf') {
      return {
        ...common,
        'Content-Type': 'application/pdf',
        'Content-Disposition': dispositionValue('inline'),
        'Content-Security-Policy': "default-src 'none'",
      };
    }
    if (PREVIEWABLE_EXTS.has(ext)) {
      return {
        ...common,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': dispositionValue('inline'),
        'Content-Security-Policy': "sandbox; default-src 'none'",
      };
    }
  }

  const downloadMime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.pdf': 'application/pdf',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.diff': 'text/plain; charset=utf-8',
    '.srt': 'text/plain; charset=utf-8',
    '.vtt': 'text/vtt; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.zip': 'application/zip',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return {
    ...common,
    'Content-Type': downloadMime[ext] ?? 'application/octet-stream',
    'Content-Disposition': dispositionValue('attachment'),
  };
}


export async function buildFederatedTaskFileAttachments(view: {
  runId: string;
  artifacts?: Array<{ name: string; sizeBytes?: number; mimeType?: string }> | null;
  summary?: string | null;
  result?: Record<string, unknown> | null;
  verifyWorkspaceFile?: (relativePath: string) => Promise<{ ok: boolean; sizeBytes?: number }>;
}): Promise<ChatFileAttachment[]> {
  const out: ChatFileAttachment[] = [];
  const seenUrls = new Set<string>();
  const runEnc = encodeURIComponent(view.runId);

  for (const item of (view.artifacts ?? []).slice(0, 20)) {
    if (!item || typeof item.name !== 'string' || !item.name.trim() || SKIP_ARTIFACT_NAMES.has(item.name)) continue;
    if (path.basename(item.name) !== item.name) continue;
    const downloadUrl = `/api/tasks/${runEnc}/artifacts/${encodeURIComponent(item.name)}/download`;
    if (seenUrls.has(downloadUrl)) continue;
    seenUrls.add(downloadUrl);
    out.push({
      name: item.name,
      ...(typeof item.sizeBytes === 'number' ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      source: 'artifact',
      runId: view.runId,
      artifactName: item.name,
      downloadUrl,
      ...(item.mimeType?.startsWith('image/') ? { previewUrl: `${downloadUrl}?inline=1` } : {}),
    });
  }

  const structured: string[] = [];
  const textCandidates = new Set<string>();
  const texts: string[] = [];
  if (typeof view.summary === 'string' && view.summary) texts.push(view.summary);
  const r = view.result;
  if (r && typeof r === 'object') {
    const stats = r['stats'] && typeof r['stats'] === 'object' ? (r['stats'] as Record<string, unknown>) : null;
    if (typeof stats?.['path'] === 'string' && stats['path']) structured.push(stats['path']);
    if (typeof r['path'] === 'string' && r['path'] && r['ok'] !== false) structured.push(r['path']);
    for (const key of ['files', 'written', 'output_files']) {
      const arr = r[key];
      if (Array.isArray(arr)) {
        for (const v of arr.slice(0, 10)) if (typeof v === 'string' && v.trim()) structured.push(v.trim());
      }
    }
    for (const k of ['summary', 'answer', 'response', 'report', 'text', 'conclusion']) {
      const v = r[k];
      if (typeof v === 'string' && v.trim()) texts.push(v);
    }
  }
  for (const text of texts) {
    for (const m of text.matchAll(/`([^`\n]{1,200})`/g)) if (m[1]) textCandidates.add(m[1].trim());
    for (const m of text.matchAll(/[\w.-]+\.(?:html?|pdf|json|csv|txt|md|py|js|ts|css|sh|xlsx|docx|pptx|zip|png|jpe?g|webp)/gi)) {
      if (m[0]) textCandidates.add(m[0]);
    }
  }

  const verifier = view.verifyWorkspaceFile;
  if (!verifier) return out;

  const candidates: string[] = [];
  const queued = new Set<string>();
  for (const item of [...structured, ...textCandidates]) {
    if (candidates.length >= 12) break;
    const raw = item.trim();
    if (!raw || raw.length > 200 || raw.includes('\0') || queued.has(raw)) continue;
    if (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('..')) continue;
    const segments = raw.split('/');
    if (segments.some((seg) => seg === '..' || seg === '.' || seg.length === 0)) continue;
    const baseName = path.basename(raw);
    if (!baseName || SKIP_ARTIFACT_NAMES.has(baseName)) continue;
    if (out.some((a) => a.name === baseName && a.source === 'artifact')) continue;
    queued.add(raw);
    candidates.push(raw);
  }

  let addedWs = 0;
  const seenRelPaths = new Set<string>();
  for (let i = 0; i < candidates.length && addedWs < 10; i += 4) {
    const batch = candidates.slice(i, i + 4);
    const checked = await Promise.all(batch.map(async (rel) => {
      try {
        return { rel, result: await verifier(rel) };
      } catch {
        return { rel, result: { ok: false as const } };
      }
    }));
    for (const { rel, result } of checked) {
      if (addedWs >= 10) break;
      if (!result || !result.ok || seenRelPaths.has(rel)) continue;
      seenRelPaths.add(rel);
      const baseUrl = `/api/tasks/${runEnc}/workspace-file/download?path=${encodeURIComponent(rel)}`;
      if (seenUrls.has(baseUrl)) continue;
      seenUrls.add(baseUrl);
      const baseName = path.basename(rel);
      const ext = path.extname(baseName).toLowerCase();
      out.push({
        name: baseName,
        ...(typeof result.sizeBytes === 'number' ? { sizeBytes: result.sizeBytes } : {}),
        source: 'workspace',
        runId: view.runId,
        relativePath: rel,
        downloadUrl: baseUrl,
        ...(PREVIEWABLE_EXTS.has(ext) ? { previewUrl: `${baseUrl}&inline=1` } : {}),
      });
      addedWs += 1;
    }
  }
  return out;
}
