export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface EmbeddedJsonResult {
  kind: 'json' | 'jsonl';
  value: unknown;
  formatted: string;
}

export interface NormalizedJsonInput {
  value: unknown;
  formatted: string;
  sourceWasJsonText: boolean;
  plainText: string | null;
}

export interface JsonSummary {
  kind: JsonKind;
  itemCount: number | null;
  charLength: number;
}

export interface JsonTreeRow {
  id: string;
  depth: number;
  keyText: string;
  isArrayIndex: boolean;
  kind: JsonKind;
  expandable: boolean;
  expanded: boolean;
  childCount: number | null;
  collapsedPreview: string | null;
  valueText: string;
  truncated: boolean;
  rawString: string | null;
  rawPreview: string | null;
  longText: boolean;
}

export const LONG_STRING_PREVIEW_CHARS = 120;
export const LONG_TEXT_PREVIEW_CHARS = 240;
export const DEFAULT_TREE_ROW_CAP = 1500;

export function jsonKindOf(value: unknown): JsonKind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'object' || t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'string';
}

export function safeJsonStringify(value: unknown, indent = 2): string {
  const ancestors: unknown[] = [];
  try {
    const out = JSON.stringify(
      value === undefined ? null : value,
      function (this: unknown, _key: string, val: unknown) {
        if (typeof val === 'bigint') return String(val);
        if (val === undefined && this === value) return null;
        if (val && typeof val === 'object') {
          while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
          if (ancestors.includes(val)) return '[Circular]';
          ancestors.push(val);
        }
        return val === undefined ? undefined : val;
      },
      indent,
    );
    return out === undefined ? 'null' : out;
  } catch {
    return String(value);
  }
}

export function parseEmbeddedJson(text: string): EmbeddedJsonResult | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      return { kind: 'json', value: parsed, formatted: safeJsonStringify(parsed, 2) };
    }
    return null;
  } catch {
    // fall through to JSONL check
  }

  if (trimmed[0] === '{' && trimmed.includes('\n')) {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && lines.every((l) => l.startsWith('{') && l.endsWith('}'))) {
      try {
        const items: unknown[] = lines.map((line) => JSON.parse(line) as unknown);
        if (items.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))) {
          return { kind: 'jsonl', value: items, formatted: safeJsonStringify(items, 2) };
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function looksLikeJsonText(text: string): boolean {
  return parseEmbeddedJson(text) !== null;
}

export function normalizeJsonInput(input: unknown): NormalizedJsonInput {
  if (typeof input === 'string') {
    const embedded = parseEmbeddedJson(input);
    if (embedded) {
      return {
        value: embedded.value,
        formatted: embedded.formatted,
        sourceWasJsonText: true,
        plainText: null,
      };
    }
    return { value: input, formatted: input, sourceWasJsonText: false, plainText: input };
  }
  const value = input === undefined ? null : input;
  return {
    value,
    formatted: safeJsonStringify(value, 2),
    sourceWasJsonText: false,
    plainText: null,
  };
}

export function summarizeJsonValue(value: unknown): JsonSummary {
  const kind = jsonKindOf(value);
  const itemCount =
    kind === 'object' ? Object.keys(value as Record<string, unknown>).length :
    kind === 'array' ? (value as unknown[]).length : null;
  return {
    kind,
    itemCount,
    charLength: safeJsonStringify(value, 0).length,
  };
}

function childPath(parentPath: string, key: string, isArrayIndex: boolean): string {
  if (isArrayIndex) return `${parentPath}[${Number(key)}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${parentPath}.${key}`;
  return `${parentPath}[${JSON.stringify(key)}]`;
}

function containerEntries(value: unknown): Array<[string, unknown, boolean]> {
  if (Array.isArray(value)) {
    return value.map((item, idx) => [String(idx), item, true]);
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, v, false]);
  }
  return [];
}

export function collectExpandablePaths(
  value: unknown,
  levels: number,
  maxContainers = 2000,
): string[] {
  const result: string[] = [];
  if (value === null || typeof value !== 'object') return result;

  type QueueItem = { entries: Array<[string, unknown, boolean]>; parentPath: string; childDepth: number };
  const queue: QueueItem[] = [];
  // Root's direct child containers sit at row depth 0; expand them when levels > 0.
  const rootEntries = containerEntries(value);
  for (const [key, val, isIdx] of rootEntries) {
    if (val !== null && typeof val === 'object') {
      queue.push({ entries: containerEntries(val), parentPath: childPath('$', key, isIdx), childDepth: 1 });
      if (0 < levels) result.push(childPath('$', key, isIdx));
    }
  }
  let head = 0;
  while (head < queue.length && result.length < maxContainers) {
    const item = queue[head++]!;
    if (item.childDepth >= levels) continue;
    for (const [key, val, isIdx] of item.entries) {
      if (val !== null && typeof val === 'object' && result.length < maxContainers) {
        const p = childPath(item.parentPath, key, isIdx);
        result.push(p);
        queue.push({ entries: containerEntries(val), parentPath: p, childDepth: item.childDepth + 1 });
      }
    }
  }
  return result.slice(0, maxContainers);
}

function stringRowMeta(value: unknown, expanded: boolean): { rawString: string | null; rawPreview: string | null; longText: boolean } {
  if (typeof value !== 'string') return { rawString: null, rawPreview: null, longText: false };
  const isLongText = value.length > 80 || value.includes('\n') || value.includes('\r');
  if (!isLongText) return { rawString: value, rawPreview: value, longText: false };
  if (expanded) return { rawString: value, rawPreview: value, longText: true };
  const cps = Array.from(value);
  const preview = cps.length > LONG_TEXT_PREVIEW_CHARS ? cps.slice(0, LONG_TEXT_PREVIEW_CHARS).join('') + '…' : value;
  return { rawString: value, rawPreview: preview, longText: true };
}

function scalarText(value: unknown, expanded: boolean): { text: string; truncated: boolean; expandable: boolean } {
  if (typeof value === 'string') {
    const full = safeJsonStringify(value, 0);
    const isLong = value.length > LONG_STRING_PREVIEW_CHARS;
    if (!isLong || expanded) return { text: full, truncated: false, expandable: isLong };
    const cps = Array.from(full);
    return { text: cps.slice(0, LONG_STRING_PREVIEW_CHARS).join('') + '…"', truncated: true, expandable: true };
  }
  if (value === undefined || value === null) return { text: 'null', truncated: false, expandable: false };
  return { text: safeJsonStringify(value, 0), truncated: false, expandable: false };
}

function inlinePreview(value: unknown, maxChars = 80): string {
  if (Array.isArray(value)) {
    const parts: string[] = [];
    let len = 2;
    for (let i = 0; i < Math.min(value.length, 6); i++) {
      const part = scalarText(value[i], false).text.slice(0, 28);
      if (len + part.length + 3 > maxChars) break;
      parts.push(part);
      len += part.length + 2;
    }
    const more = value.length > parts.length ? (parts.length > 0 ? ', …' : '…') : '';
    return `[${parts.join(', ')}${more}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const parts: string[] = [];
    let len = 2;
    for (const [k, v] of entries.slice(0, 6)) {
      const vtxt = v !== null && typeof v === 'object' ? (Array.isArray(v) ? '[…]' : '{…}') : scalarText(v, false).text.slice(0, 24);
      const part = `${JSON.stringify(k)}:${vtxt}`;
      if (len + part.length + 3 > maxChars) break;
      parts.push(part);
      len += part.length + 2;
    }
    const more = entries.length > parts.length ? (parts.length > 0 ? ',…' : '…') : '';
    return `{${parts.join(',')}${more}}`;
  }
  return String(value);
}

export function flattenJsonTree(
  value: unknown,
  expandedPaths: ReadonlySet<string>,
  maxRows: number = DEFAULT_TREE_ROW_CAP,
): { rows: JsonTreeRow[]; truncated: boolean } {
  const cap = Math.max(1, Math.floor(Number.isFinite(maxRows) ? maxRows : DEFAULT_TREE_ROW_CAP));
  const rows: JsonTreeRow[] = [];
  let truncated = false;

  const rootKind = jsonKindOf(value);
  if (rootKind !== 'object' && rootKind !== 'array') {
    const s = scalarText(value, expandedPaths.has('$'));
    rows.push({
      id: '$',
      depth: 0,
      keyText: '',
      isArrayIndex: false,
      kind: rootKind,
      expandable: s.expandable,
      expanded: s.expandable && expandedPaths.has('$'),
      childCount: null,
      collapsedPreview: null,
      valueText: s.text,
      truncated: s.truncated,
      ...stringRowMeta(value, expandedPaths.has('$')),
    });
    return { rows, truncated: false };
  }

  const rootEntries = containerEntries(value);
  if (rootEntries.length === 0) {
    rows.push({
      id: '$',
      depth: 0,
      keyText: '',
      isArrayIndex: false,
      kind: rootKind,
      expandable: false,
      expanded: true,
      childCount: 0,
      collapsedPreview: null,
      valueText: rootKind === 'array' ? '[]' : '{}',
      truncated: false,
      rawString: null,
      rawPreview: null,
      longText: false,
    });
    return { rows, truncated: false };
  }

  type Frame = { entries: Array<[string, unknown, boolean]>; index: number; depth: number; parentPath: string };
  const stack: Frame[] = [{ entries: rootEntries, index: 0, depth: 0, parentPath: '$' }];

  while (stack.length > 0) {
    if (rows.length >= cap) {
      truncated = true;
      break;
    }
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const [key, val, isArrayIndex] = frame.entries[frame.index]!;
    frame.index += 1;
    const id = childPath(frame.parentPath, key, isArrayIndex);
    const kind = jsonKindOf(val);

    if (kind === 'object' || kind === 'array') {
      const entries = containerEntries(val);
      const childCount = entries.length;
      const expandable = childCount > 0;
      const expanded = expandable && expandedPaths.has(id);
      rows.push({
        id,
        depth: frame.depth,
        keyText: key,
        isArrayIndex,
        kind,
        expandable,
        expanded,
        childCount,
        collapsedPreview: expanded ? null : inlinePreview(val),
        valueText: '',
        truncated: false,
        rawString: null,
        rawPreview: null,
        longText: false,
      });
      if (expanded && childCount > 0) {
        stack.push({ entries, index: 0, depth: frame.depth + 1, parentPath: id });
      }
    } else {
      const s = scalarText(val, expandedPaths.has(id));
      rows.push({
        id,
        depth: frame.depth,
        keyText: key,
        isArrayIndex,
        kind,
        expandable: s.expandable,
        expanded: s.expandable && expandedPaths.has(id),
        childCount: null,
        collapsedPreview: null,
        valueText: s.text,
        truncated: s.truncated,
        ...stringRowMeta(val, expandedPaths.has(id)),
      });
    }
  }

  return { rows, truncated };
}
