import { useEffect, useState } from 'preact/hooks';
import { api, artifactDownloadUrl } from '../../lib/api';
import { type Lang, t } from '../../lib/i18n';
import type { ArtifactPreviewTarget } from '../chat/InlineCards';
import { JsonTextViewer } from '../../components/JsonViewer';
import { looksLikeJsonText } from '../../lib/json-view-model';

interface ArtifactPreviewDrawerProps {
  lang: Lang;
  artifact: ArtifactPreviewTarget;
}

function renderDiffOrText(text: string, isDiff: boolean) {
  if (!isDiff) {
    return <pre class="diff-pre" style={{ whiteSpace: 'pre-wrap' }}>{text}</pre>;
  }
  return (
    <pre class="diff-pre">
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
    </pre>
  );
}

export function ArtifactPreviewBody({ lang, artifact }: ArtifactPreviewDrawerProps) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const lower = artifact.name.toLowerCase();
  const isVideo = /\.(mp4|webm)$/.test(lower);
  const isImage = /\.(png|jpg|jpeg|webp)$/.test(lower);
  const isText = /\.(md|txt|json|srt|vtt|diff|log|yaml|yml|py|ts|js|sh)$/.test(lower);
  const isDiff = lower.endsWith('.diff');

  const downloadHref = artifactDownloadUrl(artifact.taskRunId, artifact.name, false);
  const inlineHref = artifactDownloadUrl(artifact.taskRunId, artifact.name, true);

  useEffect(() => {
    if (!isText) {
      setTextContent(null);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    api
      .getArtifactText(artifact.taskRunId, artifact.name)
      .then((res) => {
        if (!active) return;
        setTextContent(res.content ?? res.text ?? JSON.stringify(res, null, 2));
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
  }, [artifact.name, artifact.taskRunId, isText]);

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
          <div style={{ display: 'flex', gap: '6px' }}>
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

      {isText && textContent !== null && (!isDiff && looksLikeJsonText(textContent) ? <JsonTextViewer text={textContent} zh={lang === 'zh'} maxHeight={620} /> : renderDiffOrText(textContent, isDiff))}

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
