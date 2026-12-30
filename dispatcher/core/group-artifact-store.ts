import fs from 'node:fs';
import path from 'node:path';
import type { ChatFileAttachment } from './chat-file-attachments.js';

export const GROUP_ARTIFACT_SPEC_REL_PATH = 'plan.md';

export type ThreadArtifactStage = 'discussion' | 'delivery';
export type GroupArtifactIntent = 'fresh_discussion' | 'direct_deliver' | 'artifact_crud' | 'artifact_query';

export interface ThreadArtifactInfo {
  path: string;
  version: number;
  stage: ThreadArtifactStage;
  workspaceDir: string;
}

const PREVIEWABLE_EXTS = new Set([
  '.html', '.htm', '.txt', '.md', '.json', '.csv', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
]);

export function classifyGroupArtifactIntent(prompt: string, activeStage: ThreadArtifactStage | null): GroupArtifactIntent {
  const t = (prompt ?? '').trim();
  if (!t) return 'fresh_discussion';

  const explicitFresh = /^(重新|再来一次|换个话题|新话题|开启新话题|另起一个)/.test(t) || /(换个全新话题|新的话题)/.test(t);
  if (explicitFresh) return 'fresh_discussion';

  const hasNegation = /(不要写代码|不需要写代码|不写代码|不要生成|不需要生成|只做方案|只讨论|仅讨论|本轮只做方案讨论)/.test(t);
  const fileVerb = /(生成|产出|制作|实现|编写|写出|交付|导出)/.test(t);
  const fileTarget = /(html|htm|网页|代码文件|脚本文件|docx|word|pptx?|excel|xlsx|pdf|可执行)/i.test(t);
  const basedOnPriorPlan = /(基于|按照|根据|按|用)[\s\S]{0,16}(方案|定稿|讨论结果|共识|设计|上面|上述|结果)[\s\S]{0,12}(生成|实现|产出|做|交付|落地)/i.test(t)
    || /(按|基于|依据)(上面|上述|刚才|前面|群里的|讨论|之前)?(的)?(方案|定稿|结论|结果)/.test(t) && /(生成|实现|产出|做|写|交付|落地)/.test(t) && !hasNegation;

  if (!hasNegation && ((fileVerb && fileTarget) || basedOnPriorPlan)) {
    return 'direct_deliver';
  }

  if (activeStage !== null) {
    if (/^(请问|问下|告诉我|查一下|查询|查看|问一句)?[\s\S]{0,40}(是多少|是什么|有哪些|当前.*参数|现在.*参数|哪一档|哪一项|参数值)[？?]?$/.test(t)) {
      return 'artifact_query';
    }
    return 'artifact_crud';
  }

  return 'fresh_discussion';
}

function assertSafeRelativePath(relPath: string): string {
  const clean = (relPath ?? '').trim();
  if (!clean || clean.length > 300 || clean.includes('\0') || clean.includes('\\')) {
    throw new Error(`Invalid relative artifact path: ${relPath}`);
  }
  if (clean.startsWith('/') || clean.startsWith('..') || /^[a-zA-Z]:/.test(clean)) {
    throw new Error(`Artifact path is outside workspace or invalid relative path: ${relPath}`);
  }
  const segs = clean.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`Artifact path segments invalid: ${relPath}`);
  }
  return clean;
}

function assertVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1) throw new Error(`Artifact version must be integer >= 1, got ${version}`);
}

export function resolveWorkspaceFileSafe(workspaceDir: string, relPath: string): string {
  const clean = assertSafeRelativePath(relPath);
  const root = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(root, clean);
  if (!candidate.startsWith(root + path.sep)) throw new Error(`Artifact path outside workspace: ${relPath}`);
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(root + path.sep)) throw new Error(`Artifact symlink escapes workspace: ${relPath}`);
  return real;
}

export function readWorkspaceTextSafe(workspaceDir: string, relPath: string, maxBytes = 2_000_000): string {
  const real = resolveWorkspaceFileSafe(workspaceDir, relPath);
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`Artifact is not a regular file: ${relPath}`);
  if (st.size > maxBytes) throw new Error(`Artifact exceeds size limit: ${st.size} > ${maxBytes}`);
  return fs.readFileSync(real, 'utf8');
}

export function assertSafeWritePath(workspaceDir: string, relPath: string): string {
  const clean = assertSafeRelativePath(relPath);
  const root = fs.realpathSync(workspaceDir);
  const segs = clean.split('/');
  let cur = root;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    if (!cur.startsWith(root + path.sep)) {
      throw new Error(`Artifact write path outside workspace: ${relPath}`);
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Artifact write path traverses symlink: ${relPath}`);
      }
      if (i < segs.length - 1 && !lst.isDirectory()) {
        throw new Error(`Artifact parent path is not a directory: ${relPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (i < segs.length - 1) {
          fs.mkdirSync(cur, { recursive: false });
        }
      } else {
        throw err;
      }
    }
  }
  return cur;
}

export function writeSpecVersion(
  workspaceDir: string,
  content: string,
  version: number,
): { relPath: string; snapshotRelPath: string; sizeBytes: number } {
  assertVersion(version);
  const text = (content ?? '').trim();
  if (!text) throw new Error('Spec artifact content must be non-empty');
  const relPath = GROUP_ARTIFACT_SPEC_REL_PATH;
  const snapshotRelPath = `versions/plan-v${version}.md`;
  const canonicalAbs = assertSafeWritePath(workspaceDir, relPath);
  const snapshotAbs = assertSafeWritePath(workspaceDir, snapshotRelPath);
  fs.writeFileSync(canonicalAbs, text, 'utf8');
  fs.writeFileSync(snapshotAbs, text, 'utf8');
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes === 0) throw new Error('Spec artifact write produced empty file');
  return { relPath, snapshotRelPath, sizeBytes };
}

export function snapshotTargetVersion(
  workspaceDir: string,
  canonicalRelPath: string,
  version: number,
): { relPath: string; snapshotRelPath: string; sizeBytes: number } {
  assertVersion(version);
  const clean = assertSafeRelativePath(canonicalRelPath);
  if (clean.startsWith('versions/')) throw new Error('Canonical target path must not be inside versions/');
  const real = resolveWorkspaceFileSafe(workspaceDir, clean);
  const buf = fs.readFileSync(real);
  if (buf.byteLength === 0) throw new Error(`Target artifact file is empty: ${clean}`);
  const base = path.basename(clean);
  const rawExt = path.extname(base);
  const ext = rawExt || '.md';
  const stem = (rawExt ? base.slice(0, -rawExt.length) : base) || 'artifact';
  const snapshotRelPath = `versions/${stem}-v${version}${ext}`;
  const snapshotAbs = assertSafeWritePath(workspaceDir, snapshotRelPath);
  fs.writeFileSync(snapshotAbs, buf);
  return { relPath: clean, snapshotRelPath, sizeBytes: buf.byteLength };
}

export function buildArtifactFileAttachment(
  threadId: string,
  snapshotRelPath: string,
  sizeBytes?: number,
): ChatFileAttachment {
  const baseUrl = `/api/agent-chat/threads/${encodeURIComponent(threadId)}/artifact-file?path=${encodeURIComponent(snapshotRelPath)}`;
  const ext = path.extname(snapshotRelPath).toLowerCase();
  return {
    name: path.basename(snapshotRelPath),
    ...(typeof sizeBytes === 'number' && sizeBytes > 0 ? { sizeBytes } : {}),
    source: 'workspace',
    runId: threadId,
    relativePath: snapshotRelPath,
    downloadUrl: baseUrl,
    ...(PREVIEWABLE_EXTS.has(ext) ? { previewUrl: `${baseUrl}&inline=1` } : {}),
  };
}
