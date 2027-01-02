import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractOfficeFile } from '../adapters/office-ooxml.js';
import { PolicyViolationError } from './policy.js';
import type { InlineImageInput } from './types.js';

export const MAX_CHAT_INPUT_ATTACHMENTS = 5;
export const MAX_CHAT_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4 MiB per attachment
export const MAX_EXTRACTED_TEXT_CHARS = 12_000;
export const MAX_TOTAL_EXTRACTED_CHARS = 28_000;

export interface RawChatInputAttachment {
  name: string;
  mimeType?: string;
  mime_type?: string;
  dataBase64?: string;
  data_base64?: string;
}

export interface ChatInputAttachmentMeta {
  name: string;
  kind: 'image' | 'office' | 'text';
  mimeType: string;
  sizeBytes: number;
  truncated?: boolean;
}

export interface PreparedChatInputAttachments {
  inlineImages: InlineImageInput[];
  promptSection: string;
  metadataItems: ChatInputAttachmentMeta[];
}

const IMAGE_MIME_ALLOWLIST = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const OFFICE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const TEXT_EXT_ALLOWLIST = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml',
  '.log', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go',
  '.rs', '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp', '.sh', '.bash',
  '.zsh', '.ps1', '.sql', '.html', '.htm', '.css', '.scss', '.xml', '.toml',
  '.ini', '.conf', '.cfg', '.diff', '.patch', '.env', '.dockerfile',
]);

export function sanitizeAttachmentFilename(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const base = path.basename(s.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 160) {
    throw new PolicyViolationError('invalid_attachment', `Invalid attachment filename: '${s.slice(0, 60)}'`);
  }
  return cleaned;
}

function stripDataUrlPrefix(raw: string): { mimeFromUrl?: string; b64: string } {
  const trimmed = raw.trim();
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { mimeFromUrl: match[1].toLowerCase(), b64: match[2].replace(/\s+/g, '') };
  }
  return { b64: trimmed.replace(/\s+/g, '') };
}

function decodeBase64Strict(b64: string, name: string): Buffer {
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    throw new PolicyViolationError('invalid_attachment', `Attachment '${name}' has invalid base64 payload`);
  }
  const estimatedBytes = Math.floor((b64.length * 3) / 4);
  if (estimatedBytes > MAX_CHAT_ATTACHMENT_BYTES + 4) {
    throw new PolicyViolationError(
      'attachment_too_large',
      `Attachment '${name}' exceeds ${Math.round(MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024))} MB limit`,
    );
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new PolicyViolationError('invalid_attachment', `Attachment '${name}' is empty`);
  }
  if (buf.length > MAX_CHAT_ATTACHMENT_BYTES) {
    throw new PolicyViolationError(
      'attachment_too_large',
      `Attachment '${name}' exceeds ${Math.round(MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024))} MB limit (${buf.length} bytes)`,
    );
  }
  return buf;
}

function resolveAttachmentKind(
  name: string,
  declaredMime?: string,
): { kind: 'image' | 'office' | 'text'; mimeType: string; ext: string } {
  const ext = path.extname(name).toLowerCase();
  const mime = (declaredMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (IMAGE_EXT_TO_MIME[ext] || IMAGE_MIME_ALLOWLIST.has(mime)) {
    const resolvedMime = IMAGE_EXT_TO_MIME[ext] ?? (IMAGE_MIME_ALLOWLIST.has(mime) ? mime : 'image/png');
    return { kind: 'image', mimeType: resolvedMime, ext: ext || '.png' };
  }
  if (OFFICE_EXT_TO_MIME[ext]) {
    return { kind: 'office', mimeType: OFFICE_EXT_TO_MIME[ext]!, ext };
  }
  if (TEXT_EXT_ALLOWLIST.has(ext) || mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
    return { kind: 'text', mimeType: mime || 'text/plain', ext };
  }
  throw new PolicyViolationError(
    'unsupported_attachment_type',
    `Unsupported attachment '${name}'. Allowed: images (.png/.jpg/.webp/.gif), Office (.docx/.xlsx/.pptx), and text/code/CSV/JSON/log files.`,
  );
}

/**
 * P63.1: Validates and prepares chat input attachments without ever mutating
 * the user's git project directory:
 * - Images -> returned as validated `inlineImages` for multimodal `image_url` parts
 * - Office (.docx/.xlsx/.pptx) -> extracted via built-in OOXML extractor in a private temp dir
 * - Text/code/CSV/logs -> decoded UTF-8 with strict NUL stripping and char caps
 */
export async function prepareChatInputAttachments(
  rawList: unknown,
): Promise<PreparedChatInputAttachments> {
  if (rawList === undefined || rawList === null) {
    return { inlineImages: [], promptSection: '', metadataItems: [] };
  }
  if (!Array.isArray(rawList)) {
    throw new PolicyViolationError('invalid_attachment', 'attachments must be an array');
  }
  if (rawList.length === 0) {
    return { inlineImages: [], promptSection: '', metadataItems: [] };
  }
  if (rawList.length > MAX_CHAT_INPUT_ATTACHMENTS) {
    throw new PolicyViolationError(
      'too_many_attachments',
      `At most ${MAX_CHAT_INPUT_ATTACHMENTS} attachments are allowed per message`,
    );
  }

  const inlineImages: InlineImageInput[] = [];
  const metadataItems: ChatInputAttachmentMeta[] = [];
  const textBlocks: string[] = [];
  let totalExtractedChars = 0;

  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new PolicyViolationError('invalid_attachment', 'Each attachment must be an object');
    }
    const item = rawItem as RawChatInputAttachment;
    const name = sanitizeAttachmentFilename(item.name);
    const rawData = item.dataBase64 ?? item.data_base64 ?? '';
    if (typeof rawData !== 'string' || !rawData.trim()) {
      throw new PolicyViolationError('invalid_attachment', `Attachment '${name}' is missing dataBase64`);
    }
    const { mimeFromUrl, b64 } = stripDataUrlPrefix(rawData);
    const declaredMime = item.mimeType ?? item.mime_type ?? mimeFromUrl;
    const { kind, mimeType, ext } = resolveAttachmentKind(name, declaredMime);
    const buf = decodeBase64Strict(b64, name);

    if (kind === 'image') {
      inlineImages.push({
        name,
        mime_type: mimeType,
        data_base64: buf.toString('base64'),
      });
      metadataItems.push({ name, kind, mimeType, sizeBytes: buf.length });
      continue;
    }

    let extracted = '';
    if (kind === 'office') {
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-chat-att-'));
      const tmpFile = path.join(tmpDir, `upload-${randomUUID().slice(0, 8)}${ext}`);
      try {
        await fsp.writeFile(tmpFile, buf, { mode: 0o600 });
        const parsed = await extractOfficeFile(tmpFile, { maxRowsPerSheet: 120 });
        const statsText = Object.entries(parsed.stats).map(([k, v]) => `${k}=${v}`).join(', ');
        extracted = `[Office ${parsed.format}${statsText ? `; ${statsText}` : ''}]\n${parsed.markdown}`;
      } catch (err) {
        throw new PolicyViolationError(
          'invalid_attachment',
          `Failed to extract Office file '${name}': ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      extracted = buf.toString('utf8').replace(/\0/g, '');
    }

    const remainingBudget = Math.max(0, MAX_TOTAL_EXTRACTED_CHARS - totalExtractedChars);
    const cap = Math.min(MAX_EXTRACTED_TEXT_CHARS, remainingBudget);
    let truncated = false;
    let body = extracted.trim();
    if (body.length > cap) {
      body = `${body.slice(0, cap)}\n...(truncated; original ${extracted.length} chars)`;
      truncated = true;
    }
    totalExtractedChars += body.length;
    metadataItems.push({
      name,
      kind,
      mimeType,
      sizeBytes: buf.length,
      ...(truncated ? { truncated: true } : {}),
    });
    textBlocks.push(`### File: ${name} (${buf.length} bytes, ${kind})\n\`\`\`\n${body}\n\`\`\``);
  }

  const sectionParts: string[] = [];
  if (inlineImages.length > 0) {
    sectionParts.push(
      `Attached images (${inlineImages.length}): ${inlineImages.map((im) => im.name).join(', ')}. Inspect the attached image(s) carefully when answering.`,
    );
  }
  if (textBlocks.length > 0) {
    sectionParts.push(...textBlocks);
  }
  const promptSection = sectionParts.length > 0
    ? `## Attached User Files\n${sectionParts.join('\n\n')}`
    : '';

  return { inlineImages, promptSection, metadataItems };
}
