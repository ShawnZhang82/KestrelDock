import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { parseMarkdown, type BlockNode, type InlineNode, type MdListItem } from '../lib/markdown-ast';
import { highlightCode, type CodeToken } from '../lib/code-highlight';

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function tokenClass(kind?: string): string | undefined {
  if (!kind) return undefined;
  const map: Record<string, string> = {
    kw: 'md-tok-kw',
    str: 'md-tok-str',
    num: 'md-tok-num',
    com: 'md-tok-com',
    lit: 'md-tok-lit',
    fn: 'md-tok-fn',
    attr: 'md-tok-attr',
    tag: 'md-tok-tag',
    op: 'md-tok-op',
  };
  return map[kind];
}

function CodeBlock({ lang, text, zh }: { lang: string; text: string; zh: boolean }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const tokens = useMemo(() => highlightCode(text, lang), [text, lang]);
  const isDiff = lang === 'diff' || lang === 'patch';
  const label = lang || (zh ? '代码' : 'code');

  async function onCopy() {
    const ok = await writeClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div class="md-code-block" data-code-block={lang || 'plain'}>
      <div class="md-code-head">
        <span class="md-code-lang mono">{label}</span>
        <button type="button" class="md-code-copy" data-code-copy onClick={() => void onCopy()}>
          {copied ? (zh ? '已复制 ✓' : 'Copied ✓') : (zh ? '复制代码' : 'Copy code')}
        </button>
      </div>
      <pre class="md-code-pre"><code>
        {isDiff
          ? text.split('\n').map((line, idx) => {
              const cls = line.startsWith('+++') || line.startsWith('---')
                ? 'diff-line'
                : line.startsWith('+')
                  ? 'diff-line add'
                  : line.startsWith('-')
                    ? 'diff-line del'
                    : line.startsWith('@@')
                      ? 'diff-line hunk'
                      : line.startsWith('diff ') || line.startsWith('index ')
                        ? 'diff-line'
                        : 'diff-line md-diff-ctx';
              return <span key={idx} class={cls}>{line || ' '}</span>;
            })
          : tokens.map((t: CodeToken, i) => {
              const cls = tokenClass(t.kind);
              return cls ? <span key={i} class={cls}>{t.text}</span> : <span key={i}>{t.text}</span>;
            })}
      </code></pre>
    </div>
  );
}

export function MarkdownCopyButton({ text, zh }: { text: string; zh: boolean }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  if (!text.trim()) return null;

  async function onCopy() {
    const ok = await writeClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button type="button" class="md-copy-md-btn" data-copy-markdown onClick={() => void onCopy()}>
      {copied ? (zh ? '已复制 ✓' : 'Copied ✓') : (zh ? '复制原文' : 'Copy MD')}
    </button>
  );
}

function renderInlineNodes(nodes: InlineNode[]): Array<JSX.Element | string> {
  return nodes.map((node, i) => renderInline(node, i));
}

function renderInline(node: InlineNode, key: number): JSX.Element | string {
  switch (node.type) {
    case 'text':
      return node.text;
    case 'br':
      return <br key={key} />;
    case 'code':
      return <code key={key} class="md-inline-code">{node.text}</code>;
    case 'strong':
      return <strong key={key} class="md-strong">{renderInlineNodes(node.children)}</strong>;
    case 'em':
      return <em key={key} class="md-em">{renderInlineNodes(node.children)}</em>;
    case 'del':
      return <del key={key} class="md-del">{renderInlineNodes(node.children)}</del>;
    case 'link':
      return (
        <a key={key} class="md-link" href={node.href} {...(node.title ? { title: node.title } : {})} target="_blank" rel="noopener noreferrer nofollow">
          {renderInlineNodes(node.children)}
        </a>
      );
    case 'image':
      return (
        <a key={key} class="md-image-link" href={node.src} target="_blank" rel="noopener noreferrer" title={node.alt}>
          <img class="md-image" src={node.src} alt={node.alt} loading="lazy" />
        </a>
      );
    default:
      return '';
  }
}

function renderListItem(item: MdListItem, idx: number, zh: boolean): JSX.Element {
  const isTask = item.checked !== undefined;
  return (
    <li key={idx} class={isTask ? 'md-li md-task-li' : 'md-li'}>
      {isTask && (
        <input
          type="checkbox"
          class="md-task-checkbox"
          checked={item.checked}
          disabled
          aria-label={item.checked ? 'completed' : 'pending'}
        />
      )}
      {item.children.map((child, ci) => renderBlock(child, ci, zh))}
    </li>
  );
}

function renderHeading(level: number, children: Array<JSX.Element | string>, key: number): JSX.Element {
  switch (level) {
    case 1: return <h1 key={key} class="md-h md-h1">{children}</h1>;
    case 2: return <h2 key={key} class="md-h md-h2">{children}</h2>;
    case 3: return <h3 key={key} class="md-h md-h3">{children}</h3>;
    case 4: return <h4 key={key} class="md-h md-h4">{children}</h4>;
    case 5: return <h5 key={key} class="md-h md-h5">{children}</h5>;
    default: return <h6 key={key} class="md-h md-h6">{children}</h6>;
  }
}

function alignStyle(align: string | null | undefined): { textAlign: 'left' | 'center' | 'right' } | undefined {
  if (align === 'center' || align === 'right' || align === 'left') return { textAlign: align };
  return undefined;
}

function renderBlock(block: BlockNode, idx: number, zh: boolean): JSX.Element | null {
  switch (block.type) {
    case 'heading':
      return renderHeading(block.level, renderInlineNodes(block.children), idx);
    case 'paragraph':
      return <p key={idx} class="md-p">{renderInlineNodes(block.children)}</p>;
    case 'code':
      return <CodeBlock key={idx} lang={block.lang} text={block.text} zh={zh} />;
    case 'blockquote':
      return <blockquote key={idx} class="md-quote">{block.children.map((b, bi) => renderBlock(b, bi, zh))}</blockquote>;
    case 'list':
      if (block.ordered) {
        return <ol key={idx} class="md-list md-ol" {...(block.start !== 1 ? { start: block.start } : {})}>{block.items.map((item, ii) => renderListItem(item, ii, zh))}</ol>;
      }
      return <ul key={idx} class="md-list md-ul">{block.items.map((item, ii) => renderListItem(item, ii, zh))}</ul>;
    case 'table':
      return (
        <div key={idx} class="md-table-wrap">
          <table class="md-table">
            <thead>
              <tr>{block.header.map((cell, ci) => <th key={ci} style={alignStyle(block.align[ci])}>{renderInlineNodes(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={ri}>{row.map((cell, ci) => <td key={ci} style={alignStyle(block.align[ci])}>{renderInlineNodes(cell)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'hr':
      return <hr key={idx} class="md-hr" />;
    default:
      return null;
  }
}

export function MarkdownMessage({ text, lang = 'zh' }: { text: string; lang?: string }) {
  const blocks = useMemo(() => parseMarkdown(text ?? ''), [text]);
  const zh = lang !== 'en';
  return <div class="md-body" data-markdown-rendered>{blocks.map((b, i) => renderBlock(b, i, zh))}</div>;
}
