import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { StateStore } from '../core/state-store.js';
import type {
  ArtifactEntry,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  extractOfficeFile,
  isOfficeFilePath,
  type DocxSectionSpec,
  type PptxSlideSpec,
  type XlsxSheetSpec,
} from './office-ooxml.js';

const execFileAsync = promisify(execFile);

export interface DeterministicToolRunResult {
  tool: string;
  ok: boolean;
  summary: string;
  contextMarkdown: string;
  stats: Record<string, unknown>;
  artifacts: ArtifactEntry[];
}

async function execSafe(
  command: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 30000,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    return { ok: true, stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

async function runGitDiffBundle(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { baseRevision?: string; paths?: string[]; maxDiffChars?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxChars = options.maxDiffChars ?? 24000;
  const pathArgs = options.paths && options.paths.length > 0 ? ['--', ...options.paths] : [];

  const statusRes = await execSafe('git', ['status', '--short', ...pathArgs], workdir, signal);
  const diffTarget = options.baseRevision ? [options.baseRevision] : ['HEAD'];
  const statRes = await execSafe(
    'git',
    ['diff', '--stat', ...diffTarget, ...pathArgs],
    workdir,
    signal,
  );
  const diffRes = await execSafe(
    'git',
    ['diff', ...diffTarget, ...pathArgs],
    workdir,
    signal,
  );

  let rawDiff = diffRes.stdout;
  let truncated = false;
  if (rawDiff.length > maxChars) {
    rawDiff = `${rawDiff.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars] ...`;
    truncated = true;
  }

  const changedFileLines = statusRes.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const bundle = [
    '# Git Diff Bundle',
    '',
    '## Status',
    '```',
    statusRes.stdout.trim() || '(clean working tree)',
    '```',
    '',
    '## Diff Stat',
    '```',
    statRes.stdout.trim() || '(no diff against base)',
    '```',
    '',
    '## Patch',
    '```diff',
    rawDiff.trim() || '(empty diff)',
    '```',
  ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'git-diff-bundle.md',
    bundle,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'git_diff_bundle',
    ok: statusRes.ok || diffRes.ok,
    summary: `Collected git diff bundle (${changedFileLines.length} status entries, ${diffRes.stdout.length} diff bytes${truncated ? ', truncated' : ''}).`,
    contextMarkdown: bundle,
    stats: {
      changed_entries: changedFileLines.length,
      diff_bytes: diffRes.stdout.length,
      truncated,
    },
    artifacts: [artifact],
  };
}

async function runRgSearch(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { pattern: string; paths?: string[]; glob?: string; maxMatches?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxMatches = Math.min(Math.max(options.maxMatches ?? 100, 1), 500);
  const args = ['--line-number', '--no-heading', '--color=never', '-m', String(maxMatches)];
  if (options.glob) {
    args.push('--glob', options.glob);
  }
  args.push('--', options.pattern);
  if (options.paths && options.paths.length > 0) {
    args.push(...options.paths);
  }

  const res = await execSafe('rg', args, workdir, signal);
  // rg exits 1 when there are simply 0 matches (not an execution error)
  const ok = res.exitCode === 0 || res.exitCode === 1;
  const lines = res.stdout
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);

  const content =
    lines.length > 0
      ? lines.join('\n')
      : ok
        ? '(no matches)'
        : `rg error (exit ${res.exitCode}): ${res.stderr}`;

  const artifact = await stateStore.writeArtifact(
    runId,
    'rg-matches.txt',
    content,
    'text/plain; charset=utf-8',
  );

  return {
    tool: 'rg_search',
    ok,
    summary: ok
      ? `ripgrep matched ${lines.length} line(s) for pattern "${options.pattern}".`
      : `ripgrep failed (exit ${res.exitCode}): ${res.stderr.slice(0, 200)}`,
    contextMarkdown: `### rg_search ("${options.pattern}")\n\`\`\`\n${content.slice(0, 12000)}\n\`\`\``,
    stats: {
      pattern: options.pattern,
      match_lines: lines.length,
      exit_code: res.exitCode,
    },
    artifacts: [artifact],
  };
}

async function runRepoSnapshot(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { paths?: string[]; maxFiles?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxFiles = Math.min(Math.max(options.maxFiles ?? 300, 10), 2000);
  const pathArgs = options.paths && options.paths.length > 0 ? ['--', ...options.paths] : [];

  const lsRes = await execSafe('git', ['ls-files', ...pathArgs], workdir, signal);
  let files: string[] = [];
  if (lsRes.ok && lsRes.stdout.trim().length > 0) {
    files = lsRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  } else {
    // Fallback for non-git workspace: single-level listing
    const entries = await fsp.readdir(workdir, { withFileTypes: true });
    files = entries
      .filter((e) => !e.name.startsWith('.git'))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  }

  const headRes = await execSafe('git', ['log', '-n', '5', '--oneline'], workdir, signal);
  const clipped = files.slice(0, maxFiles);
  const truncated = files.length > maxFiles;

  const md = [
    '# Repository Snapshot',
    '',
    '## Recent Commits',
    '```',
    headRes.ok ? headRes.stdout.trim() : '(non-git directory)',
    '```',
    '',
    `## Files (${clipped.length} of ${files.length})`,
    '```',
    clipped.join('\n') || '(empty)',
    '```',
  ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'repo-snapshot.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'repo_snapshot',
    ok: true,
    summary: `Captured repository snapshot (${files.length} tracked files${truncated ? `, showing first ${maxFiles}` : ''}).`,
    contextMarkdown: md,
    stats: {
      total_files: files.length,
      listed_files: clipped.length,
      truncated,
    },
    artifacts: [artifact],
  };
}

export async function runDeterministicTool(
  toolName: string,
  options: {
    workdir: string;
    runId: string;
    stateStore: StateStore;
    task?: string;
    baseRevision?: string;
    paths?: string[];
    toolArgs?: Record<string, unknown>;
    signal?: AbortSignal;
  },
): Promise<DeterministicToolRunResult> {
  switch (toolName) {
    case 'git_diff_bundle':
      return runGitDiffBundle(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          baseRevision:
            typeof options.toolArgs?.['base_revision'] === 'string'
              ? options.toolArgs['base_revision']
              : options.baseRevision,
          paths: options.paths,
          maxDiffChars:
            typeof options.toolArgs?.['max_diff_chars'] === 'number'
              ? options.toolArgs['max_diff_chars']
              : undefined,
        },
        options.signal,
      );

    case 'rg_search': {
      const pattern =
        typeof options.toolArgs?.['pattern'] === 'string'
          ? options.toolArgs['pattern']
          : '';
      if (!pattern) {
        throw new Error('rg_search requires inputs.tool_args.pattern');
      }
      return runRgSearch(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          pattern,
          paths: options.paths,
          glob:
            typeof options.toolArgs?.['glob'] === 'string'
              ? options.toolArgs['glob']
              : undefined,
          maxMatches:
            typeof options.toolArgs?.['max_matches'] === 'number'
              ? options.toolArgs['max_matches']
              : undefined,
        },
        options.signal,
      );
    }

    case 'repo_snapshot':
      return runRepoSnapshot(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          paths: options.paths,
          maxFiles:
            typeof options.toolArgs?.['max_files'] === 'number'
              ? options.toolArgs['max_files']
              : undefined,
        },
        options.signal,
      );

    case 'local_rag_retrieve':
      return runLocalRagRetrieve(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          query:
            typeof options.toolArgs?.['query'] === 'string'
              ? options.toolArgs['query']
              : options.task ?? '',
          paths: options.paths,
          topK:
            typeof options.toolArgs?.['top_k'] === 'number'
              ? options.toolArgs['top_k']
              : 6,
        },
      );

    case 'office_extract':
      return runOfficeExtract(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          paths: options.paths,
          maxFiles:
            typeof options.toolArgs?.['max_files'] === 'number'
              ? options.toolArgs['max_files']
              : 12,
          maxRowsPerSheet:
            typeof options.toolArgs?.['max_rows_per_sheet'] === 'number'
              ? options.toolArgs['max_rows_per_sheet']
              : 200,
          maxCharsPerFile:
            typeof options.toolArgs?.['max_chars_per_file'] === 'number'
              ? options.toolArgs['max_chars_per_file']
              : 16000,
        },
      );

    case 'office_create_docx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'document.docx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.docx') ? cleanName : `${cleanName || 'document'}.docx`;
      const title =
        typeof args['title'] === 'string' && args['title'].trim()
          ? args['title'].trim()
          : (options.task?.trim().slice(0, 80) || 'Document');
      const sections = Array.isArray(args['sections']) ? (args['sections'] as DocxSectionSpec[]) : [];
      const buf = buildDocxBuffer({
        title,
        subtitle: typeof args['subtitle'] === 'string' ? args['subtitle'] : undefined,
        author: typeof args['author'] === 'string' ? args['author'] : 'KestrelDock',
        sections,
      });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      return {
        tool: 'office_create_docx',
        ok: true,
        summary: `Created Word artifact '${artifact.name}' (${sections.length} section(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# Word Artifact Created\n\n- File: ${artifact.name}\n- Title: ${title}\n- Sections: ${sections.length}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, sections: sections.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    case 'office_create_xlsx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'workbook.xlsx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.xlsx') ? cleanName : `${cleanName || 'workbook'}.xlsx`;
      const sheets = Array.isArray(args['sheets']) ? (args['sheets'] as XlsxSheetSpec[]) : [];
      if (sheets.length === 0) {
        throw new Error('office_create_xlsx requires at least one sheet in tool_args.sheets');
      }
      const buf = buildXlsxBuffer({ sheets });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      return {
        tool: 'office_create_xlsx',
        ok: true,
        summary: `Created Excel artifact '${artifact.name}' (${sheets.length} sheet(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# Excel Artifact Created\n\n- File: ${artifact.name}\n- Sheets: ${sheets.map((s) => s.name).join(', ')}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, sheets: sheets.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    case 'office_create_pptx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'presentation.pptx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.pptx') ? cleanName : `${cleanName || 'presentation'}.pptx`;
      const title =
        typeof args['title'] === 'string' && args['title'].trim()
          ? args['title'].trim()
          : (options.task?.trim().slice(0, 80) || 'Presentation');
      const slides = Array.isArray(args['slides']) ? (args['slides'] as PptxSlideSpec[]) : [];
      if (slides.length === 0) {
        throw new Error('office_create_pptx requires at least one slide in tool_args.slides');
      }
      const buf = buildPptxBuffer({ title, slides });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      );
      return {
        tool: 'office_create_pptx',
        ok: true,
        summary: `Created PowerPoint artifact '${artifact.name}' (${slides.length} slide(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# PowerPoint Artifact Created\n\n- File: ${artifact.name}\n- Title: ${title}\n- Slides: ${slides.length}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, slides: slides.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    default:
      throw new Error(`Unsupported deterministic tool: '${toolName}'`);
  }
}

const RAG_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'runs',
  'workspaces',
  '.venv',
  'venv',
]);

const RAG_TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.json',
  '.ts',
  '.js',
  '.mjs',
  '.py',
  '.go',
  '.rs',
]);

function tokenizeForRag(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = lower.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,2}/g) ?? [];
  return Array.from(new Set(tokens));
}

async function collectRagFiles(
  workdir: string,
  focusPaths?: string[],
  maxFiles = 200,
): Promise<string[]> {
  const base = path.resolve(workdir);
  const collected: string[] = [];

  const walk = async (dirOrFile: string) => {
    if (collected.length >= maxFiles) return;
    let stat;
    try {
      stat = await fsp.stat(dirOrFile);
    } catch {
      return;
    }
    if (stat.isFile()) {
      const ext = path.extname(dirOrFile).toLowerCase();
      if (RAG_TEXT_EXTS.has(ext) && stat.size <= 512 * 1024) {
        collected.push(dirOrFile);
      }
      return;
    }
    if (!stat.isDirectory()) return;
    const entries = await fsp.readdir(dirOrFile, { withFileTypes: true });
    for (const e of entries) {
      if (collected.length >= maxFiles) break;
      if (RAG_SKIP_DIRS.has(e.name)) continue;
      await walk(path.join(dirOrFile, e.name));
    }
  };

  if (focusPaths && focusPaths.length > 0) {
    for (const rel of focusPaths) {
      const full = path.resolve(base, rel);
      if (full === base || full.startsWith(base + path.sep)) {
        await walk(full);
      }
    }
  } else {
    await walk(base);
  }
  return collected;
}

async function runLocalRagRetrieve(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { query: string; paths?: string[]; topK?: number },
): Promise<DeterministicToolRunResult> {
  const topK = Math.min(Math.max(options.topK ?? 6, 1), 20);
  const queryTerms = tokenizeForRag(options.query);
  const files = await collectRagFiles(workdir, options.paths);

  interface ScoredChunk {
    relPath: string;
    lineStart: number;
    lineEnd: number;
    score: number;
    text: string;
  }

  const chunks: ScoredChunk[] = [];
  const base = path.resolve(workdir);
  const chunkSize = 40;
  const step = 30;

  for (const fullPath of files) {
    let raw: string;
    try {
      raw = await fsp.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }
    const relPath = path.relative(base, fullPath).replace(/\\/g, '/');
    const lines = raw.split('\n');

    for (let i = 0; i < lines.length; i += step) {
      const slice = lines.slice(i, i + chunkSize);
      const text = slice.join('\n').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      let score = 0;
      for (const term of queryTerms) {
        if (lower.includes(term)) {
          score += term.length >= 4 ? 3 : 1;
        }
        if (relPath.toLowerCase().includes(term)) {
          score += 2;
        }
      }
      if (score > 0 || queryTerms.length === 0) {
        chunks.push({
          relPath,
          lineStart: i + 1,
          lineEnd: Math.min(lines.length, i + chunkSize),
          score,
          text,
        });
      }
    }
  }

  chunks.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  const selected = chunks.slice(0, topK);

  const md = [
    '# Local RAG Retrieved Excerpts',
    '',
    `- Query: ${options.query || '(broad scan)'}`,
    `- Files scanned: ${files.length} · Chunks selected: ${selected.length}`,
    '',
    ...selected.map(
      (c, idx) =>
        `## [${idx + 1}] ${c.relPath}:${c.lineStart}-${c.lineEnd} (score=${c.score})\n\`\`\`\n${c.text.slice(0, 2400)}\n\`\`\``,
    ),
  ].join('\n\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'rag-context.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'local_rag_retrieve',
    ok: true,
    summary: `Retrieved ${selected.length} relevant excerpt(s) across ${files.length} local file(s).`,
    contextMarkdown: md,
    stats: {
      files_scanned: files.length,
      chunks_scored: chunks.length,
      chunks_selected: selected.length,
    },
    artifacts: [artifact],
  };
}

const OFFICE_BINARY_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.csv', '.tsv']);

async function collectOfficeFiles(
  workdir: string,
  focusPaths?: string[],
  maxFiles = 12,
): Promise<string[]> {
  const base = path.resolve(workdir);
  const collected: string[] = [];
  const seen = new Set<string>();
  const explicitMode = Boolean(focusPaths && focusPaths.length > 0);

  const walk = async (dirOrFile: string): Promise<void> => {
    if (collected.length >= maxFiles) return;
    let stat;
    try {
      stat = await fsp.stat(dirOrFile);
    } catch {
      return;
    }
    if (stat.isFile()) {
      const ext = path.extname(dirOrFile).toLowerCase();
      const allowed = explicitMode ? isOfficeFilePath(dirOrFile) : OFFICE_BINARY_EXTS.has(ext);
      if (allowed && stat.size <= 25 * 1024 * 1024 && !seen.has(dirOrFile)) {
        seen.add(dirOrFile);
        collected.push(dirOrFile);
      }
      return;
    }
    if (!stat.isDirectory()) return;
    const entries = await fsp.readdir(dirOrFile, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (collected.length >= maxFiles) break;
      if (RAG_SKIP_DIRS.has(e.name)) continue;
      await walk(path.join(dirOrFile, e.name));
    }
  };

  if (focusPaths && focusPaths.length > 0) {
    for (const rel of focusPaths) {
      const full = path.resolve(base, rel);
      if (full === base || full.startsWith(base + path.sep)) {
        await walk(full);
      }
    }
  } else {
    await walk(base);
  }
  return collected;
}

async function runOfficeExtract(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: {
    paths?: string[];
    maxFiles?: number;
    maxRowsPerSheet?: number;
    maxCharsPerFile?: number;
  },
): Promise<DeterministicToolRunResult> {
  const maxFiles = Math.min(Math.max(options.maxFiles ?? 12, 1), 50);
  const maxCharsPerFile = Math.min(Math.max(options.maxCharsPerFile ?? 16000, 1000), 64000);
  const base = path.resolve(workdir);
  const files = await collectOfficeFiles(workdir, options.paths, maxFiles);

  const sections: string[] = [];
  const byType: Record<string, number> = {};
  const failedFiles: string[] = [];

  for (const fullPath of files) {
    const relPath = path.relative(base, fullPath).replace(/\\/g, '/');
    try {
      const extracted = await extractOfficeFile(fullPath, {
        maxRowsPerSheet: options.maxRowsPerSheet,
      });
      byType[extracted.format] = (byType[extracted.format] ?? 0) + 1;
      const body =
        extracted.markdown.length > maxCharsPerFile
          ? `${extracted.markdown.slice(0, maxCharsPerFile)}\n\n...[truncated at ${maxCharsPerFile} chars]`
          : extracted.markdown;
      const statsStr = Object.entries(extracted.stats)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      sections.push(`# File: ${relPath} (${extracted.format}; ${statsStr})\n\n${body}`);
    } catch (err) {
      failedFiles.push(`${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const md =
    sections.length > 0
      ? [
          '# Office Document Extract',
          '',
          `- Extracted files: ${sections.length} (types: ${JSON.stringify(byType)})`,
          ...(failedFiles.length > 0 ? [`- Failed files: ${failedFiles.join('; ')}`] : []),
          '',
          ...sections,
        ].join('\n\n')
      : [
          '# Office Document Extract',
          '',
          'No local office files (.docx, .xlsx, .pptx, .csv, .tsv) matched the provided paths.',
          ...(failedFiles.length > 0 ? [`Errors: ${failedFiles.join('; ')}`] : []),
        ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'office-extract.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'office_extract',
    ok: failedFiles.length === 0 || sections.length > 0,
    summary:
      sections.length > 0
        ? `Extracted ${sections.length} office document(s) (${Object.entries(byType)
            .map(([k, v]) => `${v} ${k}`)
            .join(', ')}).`
        : 'No local office files found to extract.',
    contextMarkdown: md,
    stats: {
      files_extracted: sections.length,
      failed_files: failedFiles.length,
      by_type: byType,
    },
    artifacts: [artifact],
  };
}

export class ToolWorkerAdapter implements WorkerAdapter {
  public readonly name = 'tool_worker' as const;
  public readonly kind = 'tool' as const;
  private readonly stateStore: StateStore;

  constructor(stateStore: StateStore) {
    this.stateStore = stateStore;
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const start = Date.now();
    const requestedTool =
      ctx.request.inputs?.tool ??
      (ctx.request.inputs?.tool_args?.['pattern'] ? 'rg_search' : 'repo_snapshot');

    if (!ctx.role.tools.includes(requestedTool)) {
      throw new Error(
        `Tool '${requestedTool}' is not permitted for role '${ctx.role.name}'`,
      );
    }

    ctx.onEvent({ type: 'tool_worker_start', tool: requestedTool });

    const res = await runDeterministicTool(requestedTool, {
      workdir: ctx.workspace.workdir,
      runId: ctx.runId,
      stateStore: this.stateStore,
      baseRevision: ctx.request.inputs?.base_revision,
      paths: ctx.request.inputs?.paths,
      toolArgs: ctx.request.inputs?.tool_args,
      task: ctx.request.task,
      signal: ctx.signal,
    });

    const structuredResult: Record<string, unknown> = {
      tool: res.tool,
      ok: res.ok,
      summary: res.summary,
      stats: res.stats,
      artifacts: res.artifacts.map((a) => a.name),
    };

    ctx.onEvent({
      type: 'tool_worker_end',
      tool: res.tool,
      ok: res.ok,
      artifacts: res.artifacts.map((a) => a.name),
    });

    return {
      rawText: res.contextMarkdown,
      structuredResult,
      artifacts: res.artifacts,
      metrics: {
        runtimeMs: Date.now() - start,
        turns: 1,
        toolCalls: 1,
        modelCalls: 0,
      },
      sandboxed: false,
      sandboxType: 'deterministic_in_process',
    };
  }
}
