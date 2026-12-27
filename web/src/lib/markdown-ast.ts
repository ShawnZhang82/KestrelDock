export type MdAlign = 'left' | 'center' | 'right' | null;

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'br' }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'del'; children: InlineNode[] }
  | { type: 'link'; href: string; title?: string; children: InlineNode[] }
  | { type: 'image'; src: string; alt: string };

export interface MdListItem {
  checked?: boolean;
  children: BlockNode[];
}

export type BlockNode =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'blockquote'; children: BlockNode[] }
  | { type: 'list'; ordered: boolean; start: number; items: MdListItem[] }
  | { type: 'table'; align: MdAlign[]; header: InlineNode[][]; rows: InlineNode[][][] }
  | { type: 'hr' };

const MAX_DEPTH = 20;
const ESCAPABLE_RE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number(num);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    });
}

function decodeForSchemeCheck(url: string): string {
  return url
    .replace(/&colon;/gi, ':')
    .replace(/&#0*(\d+);?/g, (_, n: string) => {
      const code = Number(n);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function isSafeMarkdownUrl(rawUrl: string, kind: 'link' | 'image'): boolean {
  if (typeof rawUrl !== 'string') return false;
  const s = rawUrl.trim();
  if (!s) return false;
  if (s.startsWith('\\') || s.startsWith('//') || s.startsWith('/\\')) return false;
  if (s.startsWith('/')) return true;

  const decoded = decodeForSchemeCheck(s);
  const colonIdx = decoded.indexOf(':');
  const slashIdx = decoded.indexOf('/');
  const boundaryIdx = colonIdx === -1 ? slashIdx : (slashIdx === -1 ? colonIdx : Math.min(colonIdx, slashIdx));

  if (boundaryIdx > 0) {
    const head = decoded.slice(0, boundaryIdx);
    if (/[\s\u0000-\u001f\u007f]/.test(head)) return false;
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(decoded);
  if (!schemeMatch) {
    // No URI scheme → treat as relative path (already excluded protocol-relative/backslash).
    return !decoded.startsWith('#') ? true : true;
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (kind === 'image') return scheme === 'http' || scheme === 'https';
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto';
}

function unescapeMarkdownUrl(url: string): string {
  return url.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
}

function pushText(out: InlineNode[], raw: string, decodeEntities = true): void {
  if (!raw) return;
  const text = decodeEntities ? decodeBasicEntities(raw) : raw;
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === 'text') last.text += text;
  else out.push({ type: 'text', text });
}

function trimTrailingSpacesOnLastText(out: InlineNode[]): void {
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.type !== 'text') break;
    last.text = last.text.replace(/[ \t]+$/, '');
    if (last.text === '') out.pop();
    else break;
  }
}

function findClosingBacktickRun(src: string, start: number, runLen: number): number {
  let j = start;
  while (j < src.length) {
    const pos = src.indexOf('`', j);
    if (pos === -1) return -1;
    let r = pos;
    while (r < src.length && src[r] === '`') r++;
    if (r - pos === runLen) return pos;
    j = r;
  }
  return -1;
}

function findMatchingBracket(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 1;
  let j = openIdx + 1;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '\\' && j + 1 < src.length) {
      j += 2;
      continue;
    }
    if (openCh === '[' && c === '`') {
      let k = j;
      while (k < src.length && src[k] === '`') k++;
      const closeCode = findClosingBacktickRun(src, k, k - j);
      if (closeCode !== -1) {
        j = closeCode + (k - j);
        continue;
      }
      j = k;
      continue;
    }
    if (c === openCh) depth++;
    else if (c === closeCh) {
      depth--;
      if (depth === 0) return j;
    }
    j++;
  }
  return -1;
}

function findClosingDelimRun(src: string, start: number, ch: string, runLen: number): number {
  let j = start;
  while (j < src.length) {
    const pos = src.indexOf(ch, j);
    if (pos === -1) return -1;
    if (pos > 0 && src[pos - 1] === '\\') {
      j = pos + 1;
      continue;
    }
    let r = pos;
    while (r < src.length && src[r] === ch) r++;
    if (r - pos === runLen) return pos;
    j = r;
  }
  return -1;
}

function parseLinkTarget(inner: string): { url: string; title?: string } | null {
  const trimmed = inner.trim();
  if (!trimmed) return { url: '' };
  let url = '';
  let rest = '';
  if (trimmed.startsWith('<')) {
    const gt = trimmed.indexOf('>');
    if (gt === -1) return null;
    url = trimmed.slice(1, gt);
    rest = trimmed.slice(gt + 1).trim();
  } else {
    let i = 0;
    while (i < trimmed.length) {
      if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
        i += 2;
        continue;
      }
      if (/\s/.test(trimmed[i]!)) break;
      i++;
    }
    url = trimmed.slice(0, i);
    rest = trimmed.slice(i).trim();
  }
  const urlClean = unescapeMarkdownUrl(url);
  let title: string | undefined;
  if (rest) {
    const m = /^"([\s\S]*)"$/m.exec(rest) || /^'([\s\S]*)'$/m.exec(rest) || /^\(([\s\S]*)\)$/m.exec(rest);
    if (m) title = m[1]!;
    else return null;
  }
  return { url: urlClean, ...(title ? { title } : {}) };
}

function plainAltText(label: string): string {
  return label.replace(/\\(.)/g, '$1').replace(/[`*_~]/g, '').trim();
}

function stripBareUrlTrailing(raw: string): string {
  let url = raw;
  const isCloser = (c: string, open: string, close: string) => {
    if (c !== close) return false;
    const opens = url.split(open).length - 1;
    const closes = url.split(close).length - 1;
    return closes > opens;
  };
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if ('.,;:!?，。；：！？、'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (isCloser(last, '(', ')') || isCloser(last, '[', ']') || isCloser(last, '{', '}')) {
      url = url.slice(0, -1);
      continue;
    }
    if ('）】》'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function parseInlineInner(src: string, depth: number): InlineNode[] {
  if (!src) return [];
  if (depth > MAX_DEPTH) return [{ type: 'text', text: src }];
  const out: InlineNode[] = [];
  let i = 0;

  while (i < src.length) {
    const c = src[i]!;

    if (c === '\\') {
      const next = src[i + 1];
      if (next === '\n') {
        trimTrailingSpacesOnLastText(out);
        out.push({ type: 'br' });
        i += 2;
        continue;
      }
      if (next && ESCAPABLE_RE.test(next)) {
        pushText(out, next, false);
        i += 2;
        continue;
      }
      pushText(out, '\\', false);
      i++;
      continue;
    }

    if (c === '\n') {
      trimTrailingSpacesOnLastText(out);
      if (out.length > 0 && out[out.length - 1]!.type !== 'br') out.push({ type: 'br' });
      i++;
      while (i < src.length && src[i] === ' ') i++;
      continue;
    }

    if (c === '`') {
      let r = i;
      while (r < src.length && src[r] === '`') r++;
      const runLen = r - i;
      const closePos = findClosingBacktickRun(src, r, runLen);
      if (closePos !== -1) {
        let content = src.slice(r, closePos).replace(/\n/g, ' ');
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim().length > 0) {
          content = content.slice(1, -1);
        }
        out.push({ type: 'code', text: content });
        i = closePos + runLen;
        continue;
      }
      pushText(out, src.slice(i, r), false);
      i = r;
      continue;
    }

    if (c === '<') {
      const rest = src.slice(i);
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
      if (auto) {
        const href = auto[1]!;
        if (isSafeMarkdownUrl(href, 'link')) {
          out.push({ type: 'link', href, children: [{ type: 'text', text: href }] });
          i += auto[0].length;
          continue;
        }
      }
      pushText(out, '<', false);
      i++;
      continue;
    }

    if (c === '!' && src[i + 1] === '[') {
      const closeBracket = findMatchingBracket(src, i + 1, '[', ']');
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const closeParen = findMatchingBracket(src, closeBracket + 1, '(', ')');
        if (closeParen !== -1) {
          const label = src.slice(i + 2, closeBracket);
          const target = parseLinkTarget(src.slice(closeBracket + 2, closeParen));
          if (target && isSafeMarkdownUrl(target.url, 'image')) {
            out.push({ type: 'image', src: target.url, alt: plainAltText(label) });
            i = closeParen + 1;
            continue;
          }
          pushText(out, plainAltText(label), false);
          i = closeParen + 1;
          continue;
        }
      }
      pushText(out, '![', false);
      i += 2;
      continue;
    }

    if (c === '[') {
      const closeBracket = findMatchingBracket(src, i, '[', ']');
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const closeParen = findMatchingBracket(src, closeBracket + 1, '(', ')');
        if (closeParen !== -1) {
          const label = src.slice(i + 1, closeBracket);
          const target = parseLinkTarget(src.slice(closeBracket + 2, closeParen));
          if (target && target.url && isSafeMarkdownUrl(target.url, 'link')) {
            out.push({
              type: 'link',
              href: target.url,
              ...(target.title ? { title: target.title } : {}),
              children: parseInlineInner(label, depth + 1),
            });
            i = closeParen + 1;
            continue;
          }
          if (target) {
            for (const child of parseInlineInner(label, depth + 1)) {
              if (child.type === 'text') pushText(out, child.text, false);
              else out.push(child);
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
      pushText(out, '[', false);
      i++;
      continue;
    }

    if (c === '~') {
      let r = i;
      while (r < src.length && src[r] === '~') r++;
      if (r - i >= 2) {
        const closePos = src.indexOf('~~', i + 2);
        if (closePos !== -1) {
          const inner = src.slice(i + 2, closePos);
          if (inner.trim().length > 0 && !/^\s/.test(inner) && !/\s$/.test(inner)) {
            out.push({ type: 'del', children: parseInlineInner(inner, depth + 1) });
            i = closePos + 2;
            continue;
          }
        }
      }
      pushText(out, src.slice(i, r), false);
      i = r;
      continue;
    }

    if (c === '*' || c === '_') {
      let r = i;
      while (r < src.length && src[r] === c) r++;
      const runLen = r - i;
      if (c === '_' && i > 0 && /[A-Za-z0-9]/.test(src[i - 1]!)) {
        pushText(out, src.slice(i, r), false);
        i = r;
        continue;
      }
      const dLen = runLen >= 3 ? 3 : runLen >= 2 ? 2 : 1;
      const openEnd = i + dLen;
      if (openEnd < src.length && !/\s/.test(src[openEnd]!)) {
        const closePos = findClosingDelimRun(src, openEnd, c, dLen);
        if (closePos !== -1) {
          const inner = src.slice(openEnd, closePos);
          if (inner.length > 0 && !/\s$/.test(inner)) {
            const children = parseInlineInner(inner, depth + 1);
            if (dLen === 3) out.push({ type: 'strong', children: [{ type: 'em', children }] });
            else if (dLen === 2) out.push({ type: 'strong', children });
            else out.push({ type: 'em', children });
            i = closePos + dLen;
            continue;
          }
        }
      }
      pushText(out, src.slice(i, r), false);
      i = r;
      continue;
    }

    if ((src.startsWith('https://', i) || src.startsWith('http://', i)) && (i === 0 || !/[A-Za-z0-9._\/-]/.test(src[i - 1]!))) {
      const rest = src.slice(i);
      const m = /^https?:\/\/[A-Za-z0-9\-._~:\/?#@!$&'()*+,;=%\[\]]+/.exec(rest);
      if (m) {
        const href = stripBareUrlTrailing(m[0]);
        if (href.length > 8 && isSafeMarkdownUrl(href, 'link')) {
          out.push({ type: 'link', href, children: [{ type: 'text', text: href }] });
          i += href.length;
          continue;
        }
      }
    }

    if (c === '&') {
      const em = /^&(?:amp|lt|gt|quot|#39|apos|#\d+);/.exec(src.slice(i, i + 12));
      if (em) {
        pushText(out, decodeBasicEntities(em[0]), false);
        i += em[0].length;
        continue;
      }
    }

    pushText(out, c, false);
    i++;
  }

  return out.filter((n) => n.type !== 'text' || n.text.length > 0);
}

export function parseInline(text: string): InlineNode[] {
  return parseInlineInner(text, 0);
}

function leadingSpaces(line: string): number {
  const m = /^ */.exec(line);
  return m ? m[0].length : 0;
}

function splitUnescapedPipes(line: string): { cells: string[]; hasPipe: boolean } {
  const trimmed = line.trim();
  const raw: string[] = [];
  let cur = '';
  let hasPipe = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i]!;
    if (c === '\\' && i + 1 < trimmed.length) {
      cur += c + trimmed[i + 1];
      i++;
      continue;
    }
    if (c === '|') {
      hasPipe = true;
      raw.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  raw.push(cur);

  let cells = raw.map((s) => s.trim());
  if (trimmed.startsWith('|')) cells = cells.slice(1);
  if (trimmed.endsWith('|') && cells.length > 0) cells = cells.slice(0, -1);
  return { cells, hasPipe };
}

function isDelimiterRow(line: string): boolean {
  const { cells, hasPipe } = splitUnescapedPipes(line);
  if (!hasPipe || cells.length === 0) return false;
  return cells.every((c) => /^:?-{1,}:?$/.test(c));
}

function alignOf(cell: string): MdAlign {
  const t = cell.trim();
  const left = t.startsWith(':');
  const right = t.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function isHrLine(line: string): boolean {
  return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

function isFenceStart(line: string): RegExpMatchArray | null {
  return /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
}

function isAtxHeading(line: string): RegExpMatchArray | null {
  return /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
}

function isBlockquoteLine(line: string): RegExpMatchArray | null {
  return /^ {0,3}>[ \t]?(.*)$/.exec(line);
}

function isListLine(line: string): RegExpMatchArray | null {
  return /^ *(?:[-*+]|\d{1,9}[.)])(?:[ \t]+.*)?$/.test(line) && !isHrLine(line) ? (/^(\s*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/.exec(line)) : null;
}

function isTableStart(lines: string[], i: number): boolean {
  if (i + 1 >= lines.length) return false;
  const head = splitUnescapedPipes(lines[i]!);
  if (!head.hasPipe || head.cells.length === 0) return false;
  if (!isDelimiterRow(lines[i + 1]!)) return false;
  const del = splitUnescapedPipes(lines[i + 1]!);
  return del.cells.length === head.cells.length;
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i] ?? '';
  return Boolean(
    isFenceStart(line) ||
      isAtxHeading(line) ||
      isHrLine(line) ||
      isBlockquoteLine(line) ||
      isListLine(line) ||
      isTableStart(lines, i),
  );
}

function parseBlocksFromLines(lines: string[], depth: number): BlockNode[] {
  if (depth > 12) return [{ type: 'paragraph', children: [{ type: 'text', text: lines.join('\n') }] }];
  const blocks: BlockNode[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (/^\s*$/.test(line)) {
      idx++;
      continue;
    }

    const fence = isFenceStart(line);
    if (fence) {
      const run = fence[1]!;
      const ch = run[0]!;
      const fenceLen = run.length;
      const info = fence[2]!.trim();
      const lang = (info.split(/[ \t]+/)[0] ?? '').replace(/^\./, '').toLowerCase();
      const body: string[] = [];
      let j = idx + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        const cm = /^ {0,3}(`+|~+)\s*$/.exec(lines[j]!);
        if (cm && cm[1]![0] === ch && cm[1]!.length >= fenceLen) {
          closed = true;
          break;
        }
        body.push(lines[j]!);
      }
      blocks.push({ type: 'code', lang, text: body.join('\n') });
      idx = closed ? j + 1 : lines.length;
      continue;
    }

    const atx = isAtxHeading(line);
    if (atx) {
      const level = atx[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const text = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      blocks.push({ type: 'heading', level, children: parseInline(text) });
      idx++;
      continue;
    }

    if (isHrLine(line)) {
      blocks.push({ type: 'hr' });
      idx++;
      continue;
    }

    if (isTableStart(lines, idx)) {
      const headerRaw = splitUnescapedPipes(line).cells;
      const delRaw = splitUnescapedPipes(lines[idx + 1]!).cells;
      const align = delRaw.map((c) => alignOf(c));
      const header = headerRaw.map((c) => parseInline(c));
      const rows: InlineNode[][][] = [];
      let r = idx + 2;
      for (; r < lines.length; r++) {
        const rowLine = lines[r]!;
        if (/^\s*$/.test(rowLine) || isFenceStart(rowLine) || isAtxHeading(rowLine) || isHrLine(rowLine)) break;
        const split = splitUnescapedPipes(rowLine);
        if (!split.hasPipe) break;
        const normalized = headerRaw.map((_, ci) => split.cells[ci] ?? '');
        rows.push(normalized.map((c) => parseInline(c)));
      }
      blocks.push({ type: 'table', align, header, rows });
      idx = r;
      continue;
    }

    const bq = isBlockquoteLine(line);
    if (bq) {
      const inner: string[] = [];
      let j = idx;
      for (; j < lines.length; j++) {
        const m = isBlockquoteLine(lines[j]!);
        if (!m) break;
        inner.push(m[1] ?? '');
      }
      blocks.push({ type: 'blockquote', children: parseBlocksFromLines(inner, depth + 1) });
      idx = j;
      continue;
    }

    const lm = isListLine(line);
    if (lm) {
      const ordered = /^\d/.test(lm[2]!);
      const start = ordered ? Math.max(1, parseInt(lm[2]!, 10) || 1) : 1;
      const baseIndent = lm[1]!.length;
      const items: MdListItem[] = [];
      let cursor = idx;

      while (cursor < lines.length) {
        const itemMatch = /^(\s*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/.exec(lines[cursor]!);
        if (!itemMatch) break;
        const itemIndent = itemMatch[1]!.length;
        const itemOrdered = /^\d/.test(itemMatch[2]!);
        if (itemOrdered !== ordered || itemIndent < baseIndent || itemIndent > baseIndent + 3) break;
        if (isHrLine(lines[cursor]!)) break;

        const rawSep = lines[cursor]!.slice(itemIndent + itemMatch[2]!.length).match(/^[ \t]*/)?.[0].length ?? 0;
        const contentCol = itemIndent + itemMatch[2]!.length + (rawSep === 0 ? 1 : Math.min(rawSep, 4));
        const firstRest = itemMatch[3] ?? '';
        const itemLines: string[] = [firstRest];
        let j = cursor + 1;

        while (j < lines.length) {
          const cur = lines[j]!;
          if (/^\s*$/.test(cur)) {
            let nb = j + 1;
            while (nb < lines.length && /^\s*$/.test(lines[nb]!)) nb++;
            if (nb >= lines.length) {
              j = lines.length;
              break;
            }
            const nbLine = lines[nb]!;
            const nbSpaces = leadingSpaces(nbLine);
            const nextSibling = isListLine(nbLine) && nbSpaces <= baseIndent + 1;
            if (nbSpaces >= contentCol && !isFenceStart(nbLine)) {
              for (let k = j; k < nb; k++) itemLines.push('');
              j = nb;
              continue;
            }
            if (nextSibling) {
              j = j; // leave blanks for outer loop to skip
            } else {
              j = j;
            }
            break;
          }
          const spaces = leadingSpaces(cur);
          if (spaces >= contentCol) {
            itemLines.push(cur.slice(Math.min(spaces, contentCol)));
            j++;
            continue;
          }
          if (!isBlockStart(lines, j)) {
            itemLines.push(cur.trim());
            j++;
            continue;
          }
          break;
        }

        let checked: boolean | undefined;
        const taskM = /^\[([ xX])\](?:[ \t]+|$)(.*)$/.exec(itemLines[0] ?? '');
        if (taskM) {
          checked = taskM[1]!.toLowerCase() === 'x';
          itemLines[0] = taskM[2] ?? '';
        }
        const childBlocks = parseBlocksFromLines(itemLines, depth + 1);
        items.push({ ...(checked !== undefined ? { checked } : {}), children: childBlocks });
        cursor = j;
      }

      blocks.push({ type: 'list', ordered, start, items });
      idx = cursor;
      continue;
    }

    // Paragraph or Setext heading
    const paraLines: string[] = [line];
    let p = idx + 1;
    if (p < lines.length) {
      const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[p]!);
      if (setext && !isBlockquoteLine(line)) {
        blocks.push({
          type: 'heading',
          level: setext[1]![0] === '=' ? 1 : 2,
          children: parseInline(line.trim()),
        });
        idx = p + 1;
        continue;
      }
    }
    while (p < lines.length) {
      const next = lines[p]!;
      if (/^\s*$/.test(next) || isBlockStart(lines, p)) break;
      paraLines.push(next);
      p++;
    }
    blocks.push({ type: 'paragraph', children: parseInline(paraLines.map((l) => l.trim()).join('\n')) });
    idx = p;
  }

  return blocks;
}

export function parseMarkdown(source: string): BlockNode[] {
  if (typeof source !== 'string' || !source) return [];
  const normalized = source.replace(/\r\n?/g, '\n');
  return parseBlocksFromLines(normalized.split('\n'), 0);
}
