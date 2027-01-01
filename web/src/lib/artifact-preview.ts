export type ArtifactPreviewKind = 'video' | 'image' | 'diff' | 'html' | 'text' | 'binary';

const VIDEO_EXT_RE = /\.(mp4|webm)$/;
const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|gif|svg)$/;
const DIFF_EXT_RE = /\.(diff|patch)$/;
const HTML_EXT_RE = /\.(html|htm)$/;
const TEXT_EXT_RE =
  /\.(md|markdown|txt|json|jsonl|srt|vtt|log|yaml|yml|toml|ini|env|csv|tsv|xml|css|scss|py|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|sql|go|rs|java|rb|php|c|cpp|h|hpp|dockerfile)$/;

export function classifyArtifactPreviewKind(name: string): ArtifactPreviewKind {
  const lower = String(name || '').trim().toLowerCase();
  if (!lower) return 'binary';
  if (VIDEO_EXT_RE.test(lower)) return 'video';
  if (IMAGE_EXT_RE.test(lower)) return 'image';
  if (DIFF_EXT_RE.test(lower)) return 'diff';
  if (HTML_EXT_RE.test(lower)) return 'html';
  if (TEXT_EXT_RE.test(lower)) return 'text';
  return 'binary';
}

export function canQuickPreviewInDrawer(name: string): boolean {
  return classifyArtifactPreviewKind(name) !== 'binary';
}
