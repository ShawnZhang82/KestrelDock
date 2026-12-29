import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { highlightCode, type CodeToken } from '../lib/code-highlight';
import {
  DEFAULT_TREE_ROW_CAP,
  collectExpandablePaths,
  flattenJsonTree,
  jsonKindOf,
  normalizeJsonInput,
  summarizeJsonValue,
  type JsonTreeRow,
} from '../lib/json-view-model';

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall back to hidden textarea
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

function tokenClass(kind?: CodeToken['kind']): string | undefined {
  return kind ? `md-tok-${kind}` : undefined;
}

function resolveZh(zh?: boolean): boolean {
  if (typeof zh === 'boolean') return zh;
  if (typeof document !== 'undefined') {
    return (document.documentElement.lang || 'zh').toLowerCase().startsWith('zh');
  }
  return true;
}

export interface JsonViewerProps {
  value: unknown;
  zh?: boolean;
  maxHeight?: number;
  defaultView?: 'tree' | 'code';
  defaultDepth?: number;
  compact?: boolean;
  title?: string;
}

type RenderItem =
  | { type: 'row'; row: JsonTreeRow }
  | { type: 'close'; depth: number; kind: 'object' | 'array' };

function buildRenderItems(rows: JsonTreeRow[]): RenderItem[] {
  const items: RenderItem[] = [];
  const openStack: Array<{ childDepth: number; kind: 'object' | 'array' }> = [];
  for (const row of rows) {
    while (openStack.length > 0 && openStack[openStack.length - 1]!.childDepth > row.depth) {
      const closed = openStack.pop()!;
      items.push({ type: 'close', depth: closed.childDepth - 1, kind: closed.kind });
    }
    items.push({ type: 'row', row });
    if ((row.kind === 'object' || row.kind === 'array') && row.expanded && (row.childCount ?? 0) > 0) {
      openStack.push({ childDepth: row.depth + 1, kind: row.kind });
    }
  }
  while (openStack.length > 0) {
    const closed = openStack.pop()!;
    items.push({ type: 'close', depth: closed.childDepth - 1, kind: closed.kind });
  }
  return items;
}

function rootSignature(value: unknown): string {
  const kind = jsonKindOf(value);
  if (kind === 'object' && value !== null) return 'object:' + Object.keys(value as Record<string, unknown>).join(',');
  if (kind === 'array') return 'array';
  return kind;
}

export function JsonViewer({
  value,
  zh: zhProp,
  maxHeight = 280,
  defaultView = 'tree',
  defaultDepth = 1,
  compact = false,
  title,
}: JsonViewerProps) {
  const zh = resolveZh(zhProp);
  const norm = useMemo(() => normalizeJsonInput(value), [value]);
  const isPlainText = norm.plainText !== null;
  const sig = useMemo(() => rootSignature(norm.value), [norm.value]);

  const [view, setView] = useState<'tree' | 'code'>(defaultView);
  const [wrapLines, setWrapLines] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(collectExpandablePaths(norm.value, defaultDepth)),
  );
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setExpanded(new Set(collectExpandablePaths(norm.value, defaultDepth)));
  }, [sig, defaultDepth]);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const treeResult = useMemo(
    () => flattenJsonTree(norm.value, expanded, DEFAULT_TREE_ROW_CAP),
    [norm.value, expanded],
  );
  const renderItems = useMemo(() => buildRenderItems(treeResult.rows), [treeResult.rows]);
  const codeTokens = useMemo(
    () => (view === 'code' && !isPlainText ? highlightCode(norm.formatted, 'json') : []),
    [norm.formatted, view, isPlainText],
  );
  const summary = useMemo(() => summarizeJsonValue(norm.value), [norm.value]);

  const togglePath = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onCopy = async () => {
    const ok = await writeClipboardText(isPlainText ? (norm.plainText ?? '') : norm.formatted);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  const kindLabelMap = zh
    ? { object: '对象', array: '数组', string: '字符串', number: '数字', boolean: '布尔', null: '空值' }
    : { object: 'Object', array: 'Array', string: 'String', number: 'Number', boolean: 'Boolean', null: 'Null' };

  const metaText = isPlainText
    ? (zh ? `纯文本 · ${norm.formatted.length} 字符` : `Plain text · ${norm.formatted.length} chars`)
    : summary.kind === 'object'
      ? (zh ? `${kindLabelMap.object} · ${summary.itemCount ?? 0} 个键` : `${kindLabelMap.object} · ${summary.itemCount ?? 0} keys`)
      : summary.kind === 'array'
        ? (zh ? `${kindLabelMap.array} · ${summary.itemCount ?? 0} 项` : `${kindLabelMap.array} · ${summary.itemCount ?? 0} items`)
        : (zh ? `${kindLabelMap[summary.kind]}` : kindLabelMap[summary.kind]);

  return (
    <div
      class={`kdk-json-card${compact ? ' compact' : ''}`}
      data-json-viewer={isPlainText ? 'text' : view}
    >
      <div class="kdk-json-head">
        <div class="kdk-json-meta">
          {title && <span class="kdk-json-title">{title}</span>}
          <span class="kdk-json-badge">{isPlainText ? (zh ? '文本' : 'TEXT') : 'JSON'}</span>
          <span class="kdk-json-summary">{metaText}</span>
          {norm.sourceWasJsonText && (
            <span class="kdk-json-subtle">{zh ? '· 已解析内嵌 JSON' : '· parsed from string'}</span>
          )}
        </div>
        <div class="kdk-json-actions">
          {!isPlainText && view === 'tree' && (summary.kind === 'object' || summary.kind === 'array') && (
            <>
              <button
                type="button"
                class="kdk-json-btn"
                title={zh ? '展开所有层级' : 'Expand all levels'}
                onClick={() => setExpanded(new Set(collectExpandablePaths(norm.value, Number.POSITIVE_INFINITY)))}
              >
                {zh ? '展开' : 'Expand'}
              </button>
              <button
                type="button"
                class="kdk-json-btn"
                title={zh ? '收起所有子层级' : 'Collapse children'}
                onClick={() => setExpanded(new Set())}
              >
                {zh ? '收起' : 'Collapse'}
              </button>
            </>
          )}
          {!isPlainText && view === 'code' && (
            <button
              type="button"
              class={`kdk-json-btn${wrapLines ? ' active' : ''}`}
              title={zh ? '切换自动换行/横向滚动' : 'Toggle line wrap'}
              onClick={() => setWrapLines((v) => !v)}
            >
              {zh ? '自动换行' : 'Wrap'}
            </button>
          )}
          {!isPlainText && (
            <div class="kdk-json-switch" role="group" aria-label={zh ? 'JSON 显示模式' : 'JSON view mode'}>
              <button
                type="button"
                class={`kdk-json-mode-btn${view === 'tree' ? ' active' : ''}`}
                onClick={() => setView('tree')}
              >
                {zh ? '树形' : 'Tree'}
              </button>
              <button
                type="button"
                class={`kdk-json-mode-btn${view === 'code' ? ' active' : ''}`}
                onClick={() => setView('code')}
              >
                {zh ? '代码' : 'Code'}
              </button>
            </div>
          )}
          <button type="button" class="kdk-json-btn kdk-json-copy" data-json-copy onClick={() => void onCopy()}>
            {copied ? (zh ? '已复制 ✓' : 'Copied ✓') : (zh ? '复制' : 'Copy')}
          </button>
        </div>
      </div>

      {isPlainText || view === 'code' ? (
        <pre
          class={`kdk-json-code mono${!wrapLines && !isPlainText ? ' nowrap' : ' wrap'}${isPlainText ? ' plain' : ''}`}
          style={{ maxHeight: `${maxHeight}px` }}
        >
          {isPlainText
            ? norm.plainText
            : codeTokens.map((t, i) => {
                const cls = tokenClass(t.kind);
                return cls ? <span key={i} class={cls}>{t.text}</span> : <span key={i}>{t.text}</span>;
              })}
        </pre>
      ) : (
        <div class="kdk-json-tree mono" style={{ maxHeight: `${maxHeight}px` }} role="tree">
          {renderItems.map((item, idx) => {
            if (item.type === 'close') {
              return (
                <div key={`close-${idx}`} class="kdk-json-row kdk-json-close-row" style={{ paddingLeft: `${8 + item.depth * 16}px` }}>
                  <span class="kdk-json-brace">{item.kind === 'array' ? ']' : '}'}</span>
                </div>
              );
            }
            const row = item.row;
            const hasKey = row.keyText !== '';
            const handleToggle = (e: MouseEvent) => {
              const sel = window.getSelection?.();
              if (sel && !sel.isCollapsed) return;
              e.stopPropagation();
              togglePath(row.id);
            };
            if (row.kind === 'string' && row.longText && row.rawString !== null) {
              return (
                <div
                  key={row.id}
                  class="kdk-json-row kdk-json-longtext-row"
                  style={{ paddingLeft: `${8 + row.depth * 16}px` }}
                  role="treeitem"
                  aria-expanded={row.expanded}
                >
                  <div class="kdk-json-longtext-head" onClick={handleToggle}>
                    <span class="kdk-json-chevron" aria-hidden="true">{row.expanded ? '▾' : '▸'}</span>
                    {hasKey && (
                      <>
                        <span class="kdk-json-key">{row.isArrayIndex ? row.keyText : JSON.stringify(row.keyText)}</span>
                        <span class="kdk-json-colon">: </span>
                      </>
                    )}
                    <span class="kdk-json-subtle">
                      {row.expanded
                        ? (zh ? '点击收起' : 'Click to collapse')
                        : (zh ? `长文本（${Array.from(row.rawString).length} 字，点击展开全文）` : `Long text (${Array.from(row.rawString).length} chars, click to expand)`)}
                    </span>
                  </div>
                  <div class="kdk-json-longtext" onClick={handleToggle}>
                    {row.rawPreview}
                    {!row.expanded && (
                      <button type="button" class="kdk-json-more-btn" onClick={(e) => { e.stopPropagation(); togglePath(row.id); }}>
                        {zh ? '展开全文' : 'Show full text'}
                      </button>
                    )}
                  </div>
                </div>
              );
            }
            return (
              <div
                key={row.id}
                class={`kdk-json-row${row.expandable ? ' expandable' : ''}`}
                style={{ paddingLeft: `${8 + row.depth * 16}px` }}
                role="treeitem"
                aria-expanded={row.expandable ? row.expanded : undefined}
                onClick={(e) => { if (row.expandable) handleToggle(e); }}
              >
                {row.expandable ? (
                  <span class="kdk-json-chevron" aria-hidden="true">{row.expanded ? '▾' : '▸'}</span>
                ) : (
                  <span class="kdk-json-chevron-spacer" />
                )}
                {hasKey && (
                  <>
                    <span class="kdk-json-key">{row.isArrayIndex ? row.keyText : JSON.stringify(row.keyText)}</span>
                    <span class="kdk-json-colon">: </span>
                  </>
                )}
                {row.kind === 'object' || row.kind === 'array' ? (
                  row.expanded ? (
                    <span class="kdk-json-brace">{row.kind === 'array' ? '[' : '{'}</span>
                  ) : (
                    <span class="kdk-json-collapsed">
                      <span class="kdk-json-preview">{row.collapsedPreview}</span>
                      {(row.childCount ?? 0) > 0 && (
                        <span class="kdk-json-count">
                          {row.childCount} {row.kind === 'array' ? (zh ? '项' : 'items') : (zh ? '键' : 'keys')}
                        </span>
                      )}
                    </span>
                  )
                ) : (
                  <span class={`kdk-json-val ${row.kind === 'string' ? 'md-tok-str' : row.kind === 'number' ? 'md-tok-num' : 'md-tok-lit'}${row.truncated ? ' truncated' : ''}`}>
                    {row.valueText}
                  </span>
                )}
              </div>
            );
          })}
          {treeResult.truncated && (
            <div class="kdk-json-limit-note">
              {zh
                ? `树形预览仅显示前 ${DEFAULT_TREE_ROW_CAP} 行；可切换「代码」或点「复制」查看完整数据。`
                : `Tree view shows first ${DEFAULT_TREE_ROW_CAP} rows; switch to Code or Copy for full data.`}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface JsonTextViewerProps {
  text: string;
  zh?: boolean;
  maxHeight?: number;
  compact?: boolean;
  title?: string;
}

/** Unified display for raw text that may itself be JSON / JSONL. */
export function JsonTextViewer({ text, zh, maxHeight, compact, title }: JsonTextViewerProps) {
  return <JsonViewer value={text} zh={zh} maxHeight={maxHeight} compact={compact} title={title} />;
}
