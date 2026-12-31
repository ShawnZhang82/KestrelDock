import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_ZIP_ENTRIES = 500;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MiB zip-bomb guard
const MAX_SINGLE_ENTRY_BYTES = 20 * 1024 * 1024; // 20 MiB per XML entry
const MAX_OFFICE_INPUT_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB max input file size

// ============================================================================
// Pure-Node ZIP Reader & Writer (Zero external dependencies, built on node:zlib)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipInputEntry {
  name: string;
  data: Buffer | string;
}

export function createZipBuffer(entries: ZipInputEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data, 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;
    const checksum = crc32(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date (2022-01-01)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD) record from end of buffer (max comment = 65535)
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid OOXML/ZIP archive: End of Central Directory record not found');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const centralSize = buf.readUInt32LE(eocdPos + 12);
  const centralOffset = buf.readUInt32LE(eocdPos + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds max allowed entry count (${MAX_ZIP_ENTRIES})`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new Error('ZIP archive central directory extends past end of file');
  }

  const out = new Map<string, Buffer>();
  let pos = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory entry');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (uncompressedSize > MAX_SINGLE_ENTRY_BYTES) {
      throw new Error(`ZIP entry '${name}' exceeds single-entry size limit`);
    }
    const remainingBudget = MAX_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
    if (remainingBudget <= 0 || uncompressedSize > remainingBudget) {
      throw new Error('ZIP archive exceeds total uncompressed size limit');
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ZIP entry '${name}'`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Compressed data out of bounds for ZIP entry '${name}'`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    const maxEntryBudget = Math.min(MAX_SINGLE_ENTRY_BYTES, remainingBudget);
    let data: Buffer;
    if (method === 0) {
      if (compressed.byteLength > maxEntryBudget) {
        throw new Error('ZIP archive exceeds total uncompressed size limit');
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      // BUG-135: Bound actual inflated bytes against remaining total budget, never trusting forged ZIP headers.
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBudget });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/maxOutputLength|Cannot create a Buffer larger/i.test(msg)) {
          throw new Error('ZIP archive exceeds total uncompressed size limit');
        }
        throw err;
      }
    } else {
      continue; // Skip exotic compression methods gracefully
    }
    totalUncompressed += data.byteLength;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive exceeds total uncompressed size limit');
    }
    out.set(name, data);
  }

  return out;
}

// ============================================================================
// XML Helpers
// ============================================================================

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  const maxCols = Math.max(...rows.map((r) => r.length), 1);
  const norm = rows.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return padded.map((c) => escapeMarkdownCell(c));
  });
  const header = norm[0]!;
  const sep = header.map(() => '---');
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...norm.slice(1).map((r) => `| ${r.join(' | ')} |`),
  ];
  return lines.join('\n');
}

function parseRelsXml(xml: string): Map<string, string> {
  const rels = new Map<string, string>();
  const re = /<Relationship\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1] ?? '';
    const idMatch = /\bId="([^"]+)"/.exec(attrs);
    const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
    if (idMatch?.[1] && targetMatch?.[1]) {
      rels.set(idMatch[1], targetMatch[1]);
    }
  }
  return rels;
}

function resolveZipRelativePath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  return path.posix.normalize(path.posix.join(baseDir, target));
}

// ============================================================================
// Extraction: Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV/TSV
// ============================================================================

export interface OfficeExtractResult {
  format: 'docx' | 'xlsx' | 'pptx' | 'csv' | 'tsv' | 'text';
  markdown: string;
  stats: Record<string, number | string>;
}

function extractWordParagraphText(pXml: string): string {
  const cleaned = pXml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<w:cr\b[^>]*\/>/g, '\n');
  const texts: string[] = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    texts.push(decodeXmlEntities(m[1] ?? ''));
  }
  return texts.join('').trim();
}

export function extractDocxBuffer(buf: Buffer): OfficeExtractResult {
  const entries = readZipEntries(buf);
  const docBuf = entries.get('word/document.xml');
  if (!docBuf) {
    throw new Error('Invalid .docx file: missing word/document.xml');
  }
  const xml = docBuf.toString('utf8');
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml);
  const body = bodyMatch?.[1] ?? xml;

  const blocks: string[] = [];
  let paragraphCount = 0;
  let tableCount = 0;

  // Iterate top-level body blocks: tables (<w:tbl>) and paragraphs (<w:p>)
  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(body)) !== null) {
    const token = match[0];
    if (token.startsWith('<w:tbl')) {
      tableCount += 1;
      const rows: string[][] = [];
      const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(token)) !== null) {
        const rowCells: string[] = [];
        const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[1] ?? '')) !== null) {
          const cellParas: string[] = [];
          const pRe = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
          let pm: RegExpExecArray | null;
          while ((pm = pRe.exec(cm[1] ?? '')) !== null) {
            const t = extractWordParagraphText(pm[0]);
            if (t) cellParas.push(t);
          }
          rowCells.push(cellParas.join(' '));
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) {
        blocks.push(formatMarkdownTable(rows));
      }
    } else {
      const text = extractWordParagraphText(token);
      if (!text) continue;
      paragraphCount += 1;
      const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(token);
      const style = styleMatch?.[1] ?? '';
      const headingMatch = /^(?:Heading|标题|Title)(\d)?$/i.exec(style);
      const isList = /<w:numPr\b/.test(token) || /^List/i.test(style);
      if (headingMatch) {
        const level = style.toLowerCase() === 'title'
          ? 1
          : Math.min(Math.max(Number(headingMatch[1] || 1), 1), 6);
        blocks.push(`${'#'.repeat(level)} ${text}`);
      } else if (isList) {
        blocks.push(`- ${text}`);
      } else {
        blocks.push(text);
      }
    }
  }

  // Optional review comments
  let commentCount = 0;
  const commentsBuf = entries.get('word/comments.xml');
  if (commentsBuf) {
    const cXml = commentsBuf.toString('utf8');
    const cRe = /<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g;
    const comments: string[] = [];
    let cm: RegExpExecArray | null;
    while ((cm = cRe.exec(cXml)) !== null) {
      const author = /\bw:author="([^"]+)"/.exec(cm[1] ?? '')?.[1] ?? 'Reviewer';
      const cText = extractWordParagraphText(cm[2] ?? '');
      if (cText) {
        commentCount += 1;
        comments.push(`- **${decodeXmlEntities(author)}**: ${cText}`);
      }
    }
    if (comments.length > 0) {
      blocks.push('## Document Comments\n' + comments.join('\n'));
    }
  }

  return {
    format: 'docx',
    markdown: blocks.join('\n\n') || '(empty Word document)',
    stats: {
      paragraphs: paragraphCount,
      tables: tableCount,
      comments: commentCount,
    },
  };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColLetters(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function extractXlsxBuffer(
  buf: Buffer,
  options: { maxRowsPerSheet?: number } = {},
): OfficeExtractResult {
  const maxRows = Math.min(Math.max(options.maxRowsPerSheet ?? 200, 10), 2000);
  const entries = readZipEntries(buf);
  const wbBuf = entries.get('xl/workbook.xml');
  if (!wbBuf) {
    throw new Error('Invalid .xlsx file: missing xl/workbook.xml');
  }

  // Parse shared strings table if present
  const sharedStrings: string[] = [];
  const sstBuf = entries.get('xl/sharedStrings.xml');
  if (sstBuf) {
    const sstXml = sstBuf.toString('utf8');
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let sim: RegExpExecArray | null;
    while ((sim = siRe.exec(sstXml)) !== null) {
      const parts: string[] = [];
      const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(sim[1] ?? '')) !== null) {
        parts.push(decodeXmlEntities(tm[1] ?? ''));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  const wbXml = wbBuf.toString('utf8');
  const relsBuf = entries.get('xl/_rels/workbook.xml.rels');
  const rels = relsBuf ? parseRelsXml(relsBuf.toString('utf8')) : new Map<string, string>();

  const sheets: Array<{ name: string; target: string }> = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const attrs = sm[1] ?? '';
    const name = decodeXmlEntities(/\bname="([^"]+)"/.exec(attrs)?.[1] ?? `Sheet${sheets.length + 1}`);
    const rId = /\br:id="([^"]+)"/.exec(attrs)?.[1];
    const relTarget = rId ? rels.get(rId) : undefined;
    const target = relTarget
      ? resolveZipRelativePath('xl', relTarget)
      : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    sheets.push({ name, target });
  }

  const sections: string[] = [];
  let totalRows = 0;
  let formulaCells = 0;

  for (const sheet of sheets) {
    const sheetBuf = entries.get(sheet.target);
    if (!sheetBuf) continue;
    const sheetXml = sheetBuf.toString('utf8');

    const parsedRows: string[][] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    let sheetRowCount = 0;

    while ((rm = rowRe.exec(sheetXml)) !== null) {
      sheetRowCount += 1;
      const rowXml = rm[1] ?? '';
      if (parsedRows.length >= maxRows) continue;

      const rowArr: string[] = [];
      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      let nextCol = 0;

      while ((cm = cellRe.exec(rowXml)) !== null) {
        const attrs = cm[1] ?? '';
        const inner = cm[2] ?? '';
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
        const colIdx = ref ? colLettersToIndex(ref) : nextCol;
        nextCol = colIdx + 1;
        while (rowArr.length <= colIdx) rowArr.push('');

        const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? '';
        const formulaMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(inner);
        const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);

        let display = '';
        if (cellType === 's' && valueMatch?.[1]) {
          const sIdx = Number(valueMatch[1]);
          display = sharedStrings[sIdx] ?? '';
        } else if (cellType === 'inlineStr') {
          const tParts: string[] = [];
          const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) {
            tParts.push(decodeXmlEntities(tm[1] ?? ''));
          }
          display = tParts.join('');
        } else if (cellType === 'b' && valueMatch?.[1]) {
          display = valueMatch[1] === '1' ? 'TRUE' : 'FALSE';
        } else if (valueMatch?.[1] !== undefined) {
          display = decodeXmlEntities(valueMatch[1]);
        }

        if (formulaMatch?.[1]) {
          formulaCells += 1;
          const formulaText = `=${decodeXmlEntities(formulaMatch[1])}`;
          display = display ? `${display} (${formulaText})` : formulaText;
        }

        rowArr[colIdx] = display;
      }

      if (rowArr.some((cell) => cell.trim().length > 0)) {
        parsedRows.push(rowArr);
      }
    }

    totalRows += sheetRowCount;
    const truncatedNote =
      sheetRowCount > maxRows ? `\n\n*(Showing first ${maxRows} of ${sheetRowCount} rows)*` : '';
    sections.push(
      `## Sheet: ${sheet.name} (${sheetRowCount} rows)\n\n${
        parsedRows.length > 0 ? formatMarkdownTable(parsedRows) : '(empty sheet)'
      }${truncatedNote}`,
    );
  }

  return {
    format: 'xlsx',
    markdown: sections.join('\n\n') || '(empty workbook)',
    stats: {
      sheets: sheets.length,
      total_rows: totalRows,
      formula_cells: formulaCells,
    },
  };
}

function extractPptParagraphs(xml: string): string[] {
  const out: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const texts: string[] = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pm[1] ?? '')) !== null) {
      texts.push(decodeXmlEntities(tm[1] ?? ''));
    }
    const joined = texts.join('').trim();
    if (joined) out.push(joined);
  }
  return out;
}

export function extractPptxBuffer(buf: Buffer): OfficeExtractResult {
  const entries = readZipEntries(buf);
  const presBuf = entries.get('ppt/presentation.xml');
  if (!presBuf) {
    throw new Error('Invalid .pptx file: missing ppt/presentation.xml');
  }

  const presXml = presBuf.toString('utf8');
  const presRelsBuf = entries.get('ppt/_rels/presentation.xml.rels');
  const presRels = presRelsBuf
    ? parseRelsXml(presRelsBuf.toString('utf8'))
    : new Map<string, string>();

  // Resolve slides in presentation order via <p:sldId r:id="..."/>
  const slidePaths: string[] = [];
  const sldIdRe = /<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/?>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sldIdRe.exec(presXml)) !== null) {
    const target = presRels.get(sm[1]!);
    if (target) {
      slidePaths.push(resolveZipRelativePath('ppt', target));
    }
  }

  // Fallback if sldId list wasn't found
  if (slidePaths.length === 0) {
    const discovered = Array.from(entries.keys())
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml$/.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml$/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    slidePaths.push(...discovered);
  }

  const sections: string[] = [];
  let notesCount = 0;

  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i]!;
    const slideBuf = entries.get(slidePath);
    if (!slideBuf) continue;
    const slideXml = slideBuf.toString('utf8');

    const lines: string[] = [];
    // Extract text shapes (<p:sp>)
    const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g;
    let spm: RegExpExecArray | null;
    let slideTitle = '';
    while ((spm = spRe.exec(slideXml)) !== null) {
      const spXml = spm[1] ?? '';
      const isTitle = /<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(spXml);
      const paras = extractPptParagraphs(spXml);
      if (paras.length === 0) continue;
      if (isTitle && !slideTitle) {
        slideTitle = paras.join(' ');
      } else {
        for (const p of paras) {
          lines.push(`- ${p}`);
        }
      }
    }

    // Extract tables (<a:tbl>)
    const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tblRe.exec(slideXml)) !== null) {
      const rows: string[][] = [];
      const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
      let trm: RegExpExecArray | null;
      while ((trm = trRe.exec(tm[1] ?? '')) !== null) {
        const cells: string[] = [];
        const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
        let tcm: RegExpExecArray | null;
        while ((tcm = tcRe.exec(trm[1] ?? '')) !== null) {
          cells.push(extractPptParagraphs(tcm[1] ?? '').join(' '));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        lines.push('', formatMarkdownTable(rows));
      }
    }

    // Check speaker notes via slide rels
    const slideBase = path.posix.basename(slidePath);
    const slideRelsPath = `ppt/slides/_rels/${slideBase}.rels`;
    const slideRelsBuf = entries.get(slideRelsPath);
    let speakerNotes = '';
    if (slideRelsBuf) {
      const sRels = parseRelsXml(slideRelsBuf.toString('utf8'));
      for (const target of sRels.values()) {
        if (target.includes('notesSlide')) {
          const notesPath = resolveZipRelativePath('ppt/slides', target);
          const notesBuf = entries.get(notesPath);
          if (notesBuf) {
            const notesParas = extractPptParagraphs(notesBuf.toString('utf8')).filter(
              (p) => !/^\d+$/.test(p),
            );
            if (notesParas.length > 0) {
              notesCount += 1;
              speakerNotes = notesParas.join('\n');
            }
          }
          break;
        }
      }
    }

    const header = slideTitle
      ? `## Slide ${i + 1}: ${slideTitle}`
      : `## Slide ${i + 1}`;
    const bodyText = lines.join('\n').trim() || '*(no text content)*';
    const notesBlock = speakerNotes ? `\n\n> **Speaker Notes**: ${speakerNotes}` : '';
    sections.push(`${header}\n\n${bodyText}${notesBlock}`);
  }

  return {
    format: 'pptx',
    markdown: sections.join('\n\n') || '(empty presentation)',
    stats: {
      slides: slidePaths.length,
      notes_count: notesCount,
    },
  };
}

export function parseDelimitedText(
  text: string,
  delimiter: ',' | '\t',
  maxRows = 200,
): { rows: string[][]; totalRows: number } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);

  return {
    rows: rows.slice(0, maxRows),
    totalRows: rows.length,
  };
}

export async function extractOfficeFile(
  filePath: string,
  options: { maxRowsPerSheet?: number } = {},
): Promise<OfficeExtractResult> {
  // BUG-135: Reject oversized input files before loading them into memory.
  const st = await fsp.stat(filePath);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${path.basename(filePath)}`);
  }
  if (st.size > MAX_OFFICE_INPUT_FILE_BYTES) {
    throw new Error(`Office input file exceeds maximum allowed size (${MAX_OFFICE_INPUT_FILE_BYTES} bytes)`);
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.docx') {
    const buf = await fsp.readFile(filePath);
    return extractDocxBuffer(buf);
  }
  if (ext === '.xlsx') {
    const buf = await fsp.readFile(filePath);
    return extractXlsxBuffer(buf, options);
  }
  if (ext === '.pptx') {
    const buf = await fsp.readFile(filePath);
    return extractPptxBuffer(buf);
  }
  if (ext === '.csv' || ext === '.tsv') {
    const text = await fsp.readFile(filePath, 'utf8');
    const maxRows = options.maxRowsPerSheet ?? 200;
    const { rows, totalRows } = parseDelimitedText(text, ext === '.tsv' ? '\t' : ',', maxRows);
    const md =
      rows.length > 0
        ? formatMarkdownTable(rows) +
          (totalRows > maxRows ? `\n\n*(Showing first ${maxRows} of ${totalRows} rows)*` : '')
        : '(empty file)';
    return {
      format: ext === '.tsv' ? 'tsv' : 'csv',
      markdown: md,
      stats: {
        total_rows: totalRows,
        columns: rows[0]?.length ?? 0,
      },
    };
  }
  const raw = await fsp.readFile(filePath, 'utf8');
  return {
    format: 'text',
    markdown: raw,
    stats: {
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.split(/\r?\n/).length,
    },
  };
}

// ============================================================================
// Creation: Valid OOXML .docx, .xlsx, .pptx Builders
// ============================================================================

export interface DocxSectionSpec {
  heading?: string;
  level?: 1 | 2 | 3;
  paragraphs?: string[];
  bullets?: string[];
  table?: {
    headers: string[];
    rows: string[][];
  };
}

export interface DocxBuildSpec {
  title: string;
  subtitle?: string;
  author?: string;
  sections: DocxSectionSpec[];
}

function buildWordParagraphXml(text: string, style?: string, bullet = false): string {
  const pPrParts: string[] = [];
  if (style) {
    pPrParts.push(`<w:pStyle w:val="${escapeXml(style)}"/>`);
  }
  if (bullet) {
    pPrParts.push(`<w:ind w:left="360"/>`);
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
  const display = bullet ? `• ${text}` : text;
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${escapeXml(display)}</w:t></w:r></w:p>`;
}

function buildWordTableXml(headers: string[], rows: string[][]): string {
  const allRows = [headers, ...rows];
  const trXml = allRows
    .map((cells, rowIdx) => {
      const tcXml = cells
        .map((cell) => {
          const rPr = rowIdx === 0 ? '<w:rPr><w:b/></w:rPr>' : '';
          const tcPr =
            rowIdx === 0 ? '<w:tcPr><w:shd w:val="clear" w:fill="E8EEF5"/></w:tcPr>' : '';
          return `<w:tc>${tcPr}<w:p><w:r>${rPr}<w:t xml:space="preserve">${escapeXml(
            String(cell ?? ''),
          )}</w:t></w:r></w:p></w:tc>`;
        })
        .join('');
      return `<w:tr>${tcXml}</w:tr>`;
    })
    .join('');

  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders></w:tblPr>${trXml}</w:tbl>`;
}

export function buildDocxBuffer(spec: DocxBuildSpec): Buffer {
  const bodyParts: string[] = [];
  bodyParts.push(buildWordParagraphXml(spec.title, 'Title'));
  if (spec.subtitle) {
    bodyParts.push(buildWordParagraphXml(spec.subtitle, 'Subtitle'));
  }

  for (const sec of spec.sections) {
    if (sec.heading) {
      const lvl = sec.level === 2 ? 'Heading2' : sec.level === 3 ? 'Heading3' : 'Heading1';
      bodyParts.push(buildWordParagraphXml(sec.heading, lvl));
    }
    for (const p of sec.paragraphs ?? []) {
      if (p.trim()) bodyParts.push(buildWordParagraphXml(p));
    }
    for (const b of sec.bullets ?? []) {
      if (b.trim()) bodyParts.push(buildWordParagraphXml(b, 'ListParagraph', true));
    }
    if (sec.table && sec.table.headers.length > 0) {
      bodyParts.push(buildWordTableXml(sec.table.headers, sec.table.rows ?? []));
    }
  }

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${bodyParts.join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>` +
    `</w:document>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="44"/><w:color w:val="1E293B"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:rPr><w:i/><w:sz w:val="26"/><w:color w:val="475569"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="0F172A"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="1E293B"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="334155"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/></w:style>` +
    `</w:styles>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
    `</Relationships>`;

  const docRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const coreXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
    `<dc:title>${escapeXml(spec.title)}</dc:title>` +
    `<dc:creator>${escapeXml(spec.author ?? 'KestrelDock Office Assistant')}</dc:creator>` +
    `</cp:coreProperties>`;

  return createZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'docProps/core.xml', data: coreXml },
  ]);
}

export type XlsxCellValue = string | number | boolean | null;

export interface XlsxSheetSpec {
  name: string;
  headers?: string[];
  rows: XlsxCellValue[][];
}

export interface XlsxBuildSpec {
  sheets: XlsxSheetSpec[];
}

function sanitizeSheetName(name: string, index: number): string {
  const cleaned = name.replace(/[\\/*?:[\]]/g, '_').trim().slice(0, 31);
  return cleaned || `Sheet${index + 1}`;
}

export function buildXlsxBuffer(spec: XlsxBuildSpec): Buffer {
  if (!spec.sheets || spec.sheets.length === 0) {
    throw new Error('XlsxBuildSpec requires at least one sheet');
  }

  const usedNames = new Set<string>();
  const normalizedSheets = spec.sheets.map((s, idx) => {
    let base = sanitizeSheetName(s.name, idx);
    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base.slice(0, 28)}_${suffix++}`;
    }
    usedNames.add(candidate.toLowerCase());
    return { ...s, safeName: candidate };
  });

  const zipEntries: ZipInputEntry[] = [];
  const sheetXmlTags: string[] = [];
  const wbRelTags: string[] = [];
  const contentTypeOverrides: string[] = [];

  normalizedSheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1;
    const allRows: Array<{ values: XlsxCellValue[]; isHeader: boolean }> = [];
    if (sheet.headers && sheet.headers.length > 0) {
      allRows.push({ values: sheet.headers, isHeader: true });
    }
    for (const r of sheet.rows) {
      allRows.push({ values: r, isHeader: false });
    }

    const rowXmlParts = allRows.map((rowObj, rIdx) => {
      const rowNum = rIdx + 1;
      const cellXmlParts = rowObj.values.map((val, cIdx) => {
        const ref = `${indexToColLetters(cIdx)}${rowNum}`;
        const styleAttr = rowObj.isHeader ? ' s="1"' : '';
        if (val === null || val === undefined) {
          return '';
        }
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`;
        }
        if (typeof val === 'boolean') {
          return `<c r="${ref}" t="b"${styleAttr}><v>${val ? 1 : 0}</v></c>`;
        }
        const str = String(val);
        if (str.startsWith('=') && str.length > 1) {
          return `<c r="${ref}"${styleAttr}><f>${escapeXml(str.slice(1))}</f></c>`;
        }
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(
          str,
        )}</t></is></c>`;
      });
      return `<row r="${rowNum}">${cellXmlParts.join('')}</row>`;
    });

    const worksheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<sheetData>${rowXmlParts.join('')}</sheetData>` +
      `</worksheet>`;

    zipEntries.push({ name: `xl/worksheets/sheet${sheetNum}.xml`, data: worksheetXml });
    sheetXmlTags.push(
      `<sheet name="${escapeXml(sheet.safeName)}" sheetId="${sheetNum}" r:id="rId${sheetNum}"/>`,
    );
    wbRelTags.push(
      `<Relationship Id="rId${sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`,
    );
    contentTypeOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
  });

  const stylesRelId = normalizedSheets.length + 1;
  wbRelTags.push(
    `<Relationship Id="rId${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  );

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>${sheetXmlTags.join('')}</sheets>` +
    `</workbook>`;

  const wbRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRelTags.join(
      '',
    )}</Relationships>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
    `</styleSheet>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    contentTypeOverrides.join('') +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  zipEntries.unshift(
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
  );

  return createZipBuffer(zipEntries);
}

export interface PptxSlideSpec {
  title: string;
  subtitle?: string;
  bullets?: string[];
  table?: {
    headers: string[];
    rows: string[][];
  };
  notes?: string;
}

export interface PptxBuildSpec {
  title: string;
  slides: PptxSlideSpec[];
}

function buildPptTableXml(headers: string[], rows: string[][]): string {
  const allRows = [headers, ...rows];
  const colCount = Math.max(headers.length, 1);
  const colWidth = Math.floor(10972800 / colCount); // 12in usable width in EMU
  const gridCols = Array.from({ length: colCount }, () => `<a:gridCol w="${colWidth}"/>`).join('');

  const trXml = allRows
    .map((cells, rIdx) => {
      const tcXml = Array.from({ length: colCount }, (_, cIdx) => {
        const val = cells[cIdx] ?? '';
        const bAttr = rIdx === 0 ? ' b="1"' : '';
        const fill = rIdx === 0 ? '<a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill>' : '';
        return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1400"${bAttr}/><a:t>${escapeXml(
          String(val),
        )}</a:t></a:r></a:p></a:txBody><a:tcPr>${fill}</a:tcPr></a:tc>`;
      }).join('');
      return `<a:tr h="370840">${tcXml}</a:tr>`;
    })
    .join('');

  return (
    `<p:graphicFrame>` +
    `<p:nvGraphicFramePr><p:cNvPr id="5" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="609600" y="3400000"/><a:ext cx="10972800" cy="2800000"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${trXml}</a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`
  );
}

export function buildPptxBuffer(spec: PptxBuildSpec): Buffer {
  if (!spec.slides || spec.slides.length === 0) {
    throw new Error('PptxBuildSpec requires at least one slide');
  }

  const zipEntries: ZipInputEntry[] = [];
  const sldIdTags: string[] = [];
  const presRelTags: string[] = [
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
  ];
  const contentTypeOverrides: string[] = [
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
  ];

  spec.slides.forEach((slide, idx) => {
    const slideNum = idx + 1;
    const relId = `rId${slideNum + 1}`;
    const sldId = 256 + idx;
    sldIdTags.push(`<p:sldId id="${sldId}" r:id="${relId}"/>`);
    presRelTags.push(
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${slideNum}.xml"/>`,
    );
    contentTypeOverrides.push(
      `<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );

    const shapes: string[] = [];
    // Title shape
    shapes.push(
      `<p:sp>` +
        `<p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="609600" y="365760"/><a:ext cx="10972800" cy="914400"/></a:xfrm></p:spPr>` +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"/><a:t>${escapeXml(
          slide.title,
        )}</a:t></a:r></a:p></p:txBody>` +
        `</p:sp>`,
    );

    // Subtitle / Bullets body shape
    const bodyParas: string[] = [];
    if (slide.subtitle) {
      bodyParas.push(
        `<a:p><a:r><a:rPr lang="en-US" sz="2000" i="1"/><a:t>${escapeXml(
          slide.subtitle,
        )}</a:t></a:r></a:p>`,
      );
    }
    for (const bullet of slide.bullets ?? []) {
      if (!bullet.trim()) continue;
      bodyParas.push(
        `<a:p><a:pPr marL="228600" indent="-228600"><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="1800"/><a:t>${escapeXml(
          bullet,
        )}</a:t></a:r></a:p>`,
      );
    }
    if (bodyParas.length > 0) {
      const bodyHeight = slide.table ? 1850000 : 4800000;
      shapes.push(
        `<p:sp>` +
          `<p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>` +
          `<p:spPr><a:xfrm><a:off x="609600" y="1400000"/><a:ext cx="10972800" cy="${bodyHeight}"/></a:xfrm></p:spPr>` +
          `<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bodyParas.join('')}</p:txBody>` +
          `</p:sp>`,
      );
    }

    if (slide.table && slide.table.headers.length > 0) {
      shapes.push(buildPptTableXml(slide.table.headers, slide.table.rows ?? []));
    }

    const slideXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      shapes.join('') +
      `</p:spTree></p:cSld></p:sld>`;

    zipEntries.push({ name: `ppt/slides/slide${slideNum}.xml`, data: slideXml });

    const slideRelTags = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];

    if (slide.notes && slide.notes.trim()) {
      slideRelTags.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`,
      );
      contentTypeOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      );
      const notesXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree>` +
        `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
        `<p:grpSpPr/>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>` +
        `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(
          slide.notes.trim(),
        )}</a:t></a:r></a:p></p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:notes>`;
      zipEntries.push({ name: `ppt/notesSlides/notesSlide${slideNum}.xml`, data: notesXml });
      const notesRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${slideNum}.xml"/>` +
        `</Relationships>`;
      zipEntries.push({
        name: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        data: notesRelsXml,
      });
    }

    const slideRelsXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRelTags.join(
        '',
      )}</Relationships>`;
    zipEntries.push({ name: `ppt/slides/_rels/slide${slideNum}.xml.rels`, data: slideRelsXml });
  });

  // Minimal 16:9 widescreen presentation shell
  const presentationXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${sldIdTags.join('')}</p:sldIdLst>` +
    `<p:sldSz cx="12192000" cy="6858000"/>` +
    `<p:notesSz cx="6858000" cy="9144000"/>` +
    `</p:presentation>`;

  const presRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRelTags.join(
      '',
    )}</Relationships>`;

  const slideMasterXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `</p:sldMaster>`;

  const slideMasterRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
    `</Relationships>`;

  const slideLayoutXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj">` +
    `<p:cSld name="Title and Content"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
    `</p:sldLayout>`;

  const slideLayoutRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
    `</Relationships>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    contentTypeOverrides.join('') +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
    `</Relationships>`;

  zipEntries.unshift(
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'ppt/presentation.xml', data: presentationXml },
    { name: 'ppt/_rels/presentation.xml.rels', data: presRelsXml },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: slideMasterXml },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: slideMasterRelsXml },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: slideLayoutXml },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: slideLayoutRelsXml },
  );

  return createZipBuffer(zipEntries);
}

export const OFFICE_SUPPORTED_EXTS = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.md',
  '.txt',
]);

export function isOfficeFilePath(filePath: string): boolean {
  return OFFICE_SUPPORTED_EXTS.has(path.extname(filePath).toLowerCase());
}

export function isBinaryOfficeExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return lower === '.docx' || lower === '.xlsx' || lower === '.pptx';
}

export function fileExistsSafe(fullPath: string): boolean {
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}
