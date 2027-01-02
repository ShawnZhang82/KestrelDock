import fs from 'node:fs';
import path from 'node:path';
import type { ChatFileAttachment } from './chat-file-attachments.js';
import { computeUnifiedDiff } from './run-file-journal.js';

export const GROUP_ARTIFACT_SPEC_REL_PATH = 'plan.md';

export type ThreadArtifactStage = 'discussion' | 'delivery';
export type GroupArtifactIntent = 'fresh_discussion' | 'direct_deliver' | 'artifact_crud' | 'artifact_query' | 'status_query';
export type GroupDeliverableKind = 'html_animation' | 'html_page' | 'code' | 'doc' | 'general';

export interface GroupDeliverableContract {
  originalGoal: string;
  deliverableKind: GroupDeliverableKind;
  expectMotion: boolean;
  wantsArtifactByDefault: boolean;
  suggestedTargetFileName: string;
}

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

export function isGroupStatusQuery(prompt: string): boolean {
  const t = (prompt ?? '').trim();
  if (!t) return false;
  if (t.length > 80) return false;
  return /(任务还在继续|还在继续(吗|么)|还在(跑|运行|执行)(吗|么)?|进度(如何|怎么样|多少)|什么进度|进行到哪|状态(如何|怎么样)|跑完了吗|做完了吗|卡住了吗)/.test(t);
}

export function classifyGroupArtifactIntent(prompt: string, activeStage: ThreadArtifactStage | null): GroupArtifactIntent {
  const t = (prompt ?? '').trim();
  if (!t) return 'fresh_discussion';

  if (isGroupStatusQuery(t)) return 'status_query';

  const explicitFresh = /^(重新|再来一次|换个话题|新话题|开启新话题|另起一个)/.test(t) || /(换个全新话题|新的话题)/.test(t);
  if (explicitFresh) return 'fresh_discussion';

  const hasNegation = /(不要写代码|不需要写代码|不写代码|不要生成|不需要生成|别生成|勿生成|无需生成|只做方案|只出方案|仅出方案|只讨论|仅讨论|本轮只做方案讨论)/.test(t);
  const fileVerb = /(生成|产出|制作|实现|编写|写出|交付|导出|设计)/.test(t);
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

export function inferDeliverableKind(text: string): GroupDeliverableKind {
  const hasHtml = /(html?|网页|web\s*页面)/i.test(text);
  const motion = /(动画|动态效果|持续运动|会动|动态展示|逐帧|animation|animate)/i.test(text);
  if (hasHtml && motion) return 'html_animation';
  if (hasHtml) return 'html_page';
  if (/(代码|脚本|程序|python)/i.test(text)) return 'code';
  if (/(方案|报告|文档|prd|规格书|计划书)/i.test(text)) return 'doc';
  return 'general';
}

export function resolveThreadOriginalGoal(
  messages: Array<{ id?: number; senderRole?: string; content?: string }>,
  currentPrompt: string,
): string {
  const userMsgs = messages
    .filter((m) => m.senderRole === 'user' && typeof m.content === 'string' && m.content.trim().length > 0)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const isGreeting = (s: string) => /^(hi|hello|hey|你好|您好|在吗|在么|哈喽|早|早上好|喂)[!！~。\s]*$/i.test(s.trim());
  const substantive = userMsgs.find((m) => !isGreeting(m.content!.trim()));
  return (substantive ?? userMsgs[0])?.content?.trim() || currentPrompt;
}

export function buildGroupDeliverableContract(originalGoal: string, currentPrompt: string): GroupDeliverableContract {
  const combined = `${originalGoal}\n${currentPrompt}`;
  const deliverableKind = inferDeliverableKind(combined);
  const expectMotion = deliverableKind === 'html_animation';
  const wantsArtifactByDefault = deliverableKind === 'html_animation' || deliverableKind === 'html_page';
  const suggestedTargetFileName = deliverableKind === 'html_animation'
    ? 'animation.html'
    : deliverableKind === 'html_page'
      ? 'deliverable.html'
      : 'deliverable.md';
  return { originalGoal, deliverableKind, expectMotion, wantsArtifactByDefault, suggestedTargetFileName };
}

export function assessSpecFidelity(
  specText: string,
  contract: GroupDeliverableContract,
): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const s = specText ?? '';
  if (contract.expectMotion || contract.deliverableKind === 'html_animation') {
    if (/(非动态|静态展示|静态骑行|不做动画|不做动态|纯静态|无需动画)/.test(s)) {
      issues.push('方案草稿将需要持续运动的动态作品写成了静态/非动态展示（如「非动态」「静态展示」），与原始目标冲突');
    }
  }
  if (contract.deliverableKind !== 'doc') {
    if (/交付物(?:为|是|仅限|仅包括)[^\n]{0,30}(?:Markdown|\.md|纯方案文档)/i.test(s)) {
      issues.push('方案草稿把最终交付物限定为纯 Markdown 方案文档而非目标制品');
    }
  }
  return { ok: issues.length === 0, issues };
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

export const MAX_ARTIFACT_SNAPSHOT_BYTES = 25 * 1024 * 1024;

export function snapshotTargetVersion(
  workspaceDir: string,
  canonicalRelPath: string,
  version: number,
): { relPath: string; snapshotRelPath: string; sizeBytes: number } {
  assertVersion(version);
  const clean = assertSafeRelativePath(canonicalRelPath);
  if (clean.startsWith('versions/')) throw new Error('Canonical target path must not be inside versions/');
  const real = resolveWorkspaceFileSafe(workspaceDir, clean);
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`Target artifact path is not a regular file: ${clean}`);
  if (st.size === 0) throw new Error(`Target artifact file is empty: ${clean}`);
  if (st.size > MAX_ARTIFACT_SNAPSHOT_BYTES) {
    throw new Error(`Target artifact file exceeds ${Math.round(MAX_ARTIFACT_SNAPSHOT_BYTES / (1024 * 1024))} MB snapshot limit: ${clean}`);
  }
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

export function diffArtifactVersions(
  workspaceDir: string,
  canonicalRelPath: string,
  fromVersion: number,
  toVersion: number,
): { diff: string; from_path: string; to_path: string } {
  assertVersion(fromVersion);
  assertVersion(toVersion);
  const clean = assertSafeRelativePath(canonicalRelPath);
  const base = path.basename(clean);
  const rawExt = path.extname(base);
  const ext = rawExt || '.md';
  const stem = (rawExt ? base.slice(0, -rawExt.length) : base) || 'artifact';
  const fromPath = `versions/${stem}-v${fromVersion}${ext}`;
  const toPath = `versions/${stem}-v${toVersion}${ext}`;
  const fromText = readWorkspaceTextSafe(workspaceDir, fromPath);
  const toText = readWorkspaceTextSafe(workspaceDir, toPath);
  return {
    diff: computeUnifiedDiff(clean, fromText, toText),
    from_path: fromPath,
    to_path: toPath,
  };
}

export function restoreArtifactVersion(
  workspaceDir: string,
  canonicalRelPath: string,
  targetVersion: number,
  nextVersion: number,
): { relPath: string; snapshotRelPath: string; sizeBytes: number; restoredFromVersion: number } {
  assertVersion(targetVersion);
  assertVersion(nextVersion);
  const clean = assertSafeRelativePath(canonicalRelPath);
  if (clean.startsWith('versions/')) throw new Error('Canonical target path must not be inside versions/');
  const base = path.basename(clean);
  const rawExt = path.extname(base);
  const ext = rawExt || '.md';
  const stem = (rawExt ? base.slice(0, -rawExt.length) : base) || 'artifact';
  const sourceRelPath = `versions/${stem}-v${targetVersion}${ext}`;
  const sourceReal = resolveWorkspaceFileSafe(workspaceDir, sourceRelPath);
  const st = fs.statSync(sourceReal);
  if (!st.isFile()) throw new Error(`Snapshot version v${targetVersion} is not a regular file`);
  if (st.size === 0) throw new Error(`Snapshot version v${targetVersion} is empty`);
  if (st.size > MAX_ARTIFACT_SNAPSHOT_BYTES) {
    throw new Error(`Snapshot version v${targetVersion} exceeds ${Math.round(MAX_ARTIFACT_SNAPSHOT_BYTES / (1024 * 1024))} MB limit`);
  }
  const buf = fs.readFileSync(sourceReal);
  if (buf.byteLength === 0) throw new Error(`Snapshot version v${targetVersion} is empty`);
  const canonicalAbs = assertSafeWritePath(workspaceDir, clean);
  fs.writeFileSync(canonicalAbs, buf);
  const snap = snapshotTargetVersion(workspaceDir, clean, nextVersion);
  return { ...snap, restoredFromVersion: targetVersion };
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
