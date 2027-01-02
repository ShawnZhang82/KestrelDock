import { useEffect, useState } from 'preact/hooks';
import { api, artifactDownloadUrl } from '../../lib/api';
import { type Lang, t } from '../../lib/i18n';
import type { ArtifactPreviewTarget } from '../chat/InlineCards';
import { JsonTextViewer } from '../../components/JsonViewer';
import { looksLikeJsonText } from '../../lib/json-view-model';
import { classifyArtifactPreviewKind } from '../../lib/artifact-preview';

interface ArtifactPreviewDrawerProps {
  lang: Lang;
  artifact: ArtifactPreviewTarget;
}

function renderDiffOrText(text: string, isDiff: boolean, label: string) {
  if (!isDiff) {
    return (
      <pre class="diff-pre" tabIndex={0} role="region" aria-label={label} style={{ whiteSpace: 'pre-wrap' }}>
        <code>{text}</code>
      </pre>
    );
  }
  return (
    <pre class="diff-pre" tabIndex={0} role="region" aria-label={label}>
      <code>
        {text.split('\n').map((line, i) => {
          const cls = line.startsWith('+') && !line.startsWith('+++')
            ? 'diff-line add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'diff-line del'
              : line.startsWith('@@')
                ? 'diff-line hunk'
                : 'diff-line';
          return <span key={i} class={cls}>{line}</span>;
        })}
      </code>
    </pre>
  );
}

export function ArtifactPreviewBody({ lang, artifact }: ArtifactPreviewDrawerProps) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const previewKind = classifyArtifactPreviewKind(artifact.name);
  const isVideo = previewKind === 'video';
  const isImage = previewKind === 'image';
  const isDiff = previewKind === 'diff';
  const isHtml = previewKind === 'html';
  const isText = previewKind === 'text' || isDiff || isHtml;

  const downloadHref = artifact.downloadUrl || artifactDownloadUrl(artifact.taskRunId, artifact.name, false);
  const inlineHref = artifact.previewUrl || artifact.downloadUrl || artifactDownloadUrl(artifact.taskRunId, artifact.name, true);
  const hasDirectUrl = Boolean(artifact.downloadUrl);

  useEffect(() => {
    if (!isText) {
      setTextContent(null);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    const loadText = hasDirectUrl
      ? fetch(inlineHref, { credentials: 'same-origin', cache: 'no-store' }).then(async (res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const raw = await res.text();
          return raw.length > 131072 ? `${raw.slice(0, 131072)}\n\n… (truncated to 128 KB)` : raw;
        })
      : api
          .getArtifactText(artifact.taskRunId, artifact.name)
          .then((res) => res.content ?? res.text ?? JSON.stringify(res, null, 2));

    loadText
      .then((text) => {
        if (!active) return;
        setTextContent(text);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Failed to load artifact content');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [artifact.name, artifact.taskRunId, hasDirectUrl, inlineHref, isText]);

  async function copyText() {
    if (!textContent) return;
    try {
      await navigator.clipboard.writeText(textContent);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong class="mono" style={{ fontSize: '12.5px' }}>{artifact.name}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {isHtml && (
              <a class="pill-btn" href={inlineHref} target="_blank" rel="noopener noreferrer">
                ↗ {lang === 'zh' ? '在浏览器打开' : 'Open in browser'}
              </a>
            )}
            {textContent && (
              <button type="button" class="pill-btn" onClick={() => void copyText()}>
                {copied ? t(lang, 'copied') : t(lang, 'copyContent')}
              </button>
            )}
            <a class="pill-btn primary" href={downloadHref} download={artifact.name}>
              ↓ {t(lang, 'downloadFile')}
            </a>
          </div>
        </div>
        <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          {artifact.stageId ? `${artifact.stageId} · ` : ''}{artifact.taskRunId}
        </div>
      </div>

      {isVideo && (
        <video class="media-preview-video" controls preload="metadata" src={inlineHref} />
      )}

      {isImage && (
        <img class="media-preview-img" src={inlineHref} alt={artifact.name} />
      )}

      {isText && loading && (
        <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>Loading…</div>
      )}

      {error && (
        <div style={{ fontSize: '12.5px', color: 'var(--err)' }}>{error}</div>
      )}

      {isText && textContent !== null && (!isDiff && !isHtml && looksLikeJsonText(textContent) ? <JsonTextViewer text={textContent} zh={lang === 'zh'} maxHeight={620} /> : renderDiffOrText(textContent, isDiff, artifact.name))}

      {!isVideo && !isImage && !isText && (
        <div class="inline-card" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
          {lang === 'zh'
            ? '二进制交付物（如 PPTX / DOCX / XLSX），请点击上方「下载原文件」在本地打开。'
            : 'Binary deliverable (PPTX / DOCX / XLSX). Click Download File above to open locally.'}
        </div>
      )}
    </div>
  );
}
