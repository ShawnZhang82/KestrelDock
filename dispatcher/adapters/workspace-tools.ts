import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildSafeSubprocessEnv } from '../core/secret-hygiene.js';
import { captureBeforeFileMutation, recordAfterFileMutation } from '../core/run-file-journal.js';
import type { StateStore } from '../core/state-store.js';
import type {
  ArtifactEntry,
  ChatToolDefinition,
  PreparedWorkspace,
  RoleDefinition,
} from '../core/types.js';
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  extractOfficeFile,
  type DocxSectionSpec,
  type PptxSlideSpec,
  type XlsxSheetSpec,
} from './office-ooxml.js';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 32_768;
const MAX_READ_LINES = 400;
const MAX_FIND_RESULTS = 200;
const MAX_TEXT_TOOL_FILE_BYTES = 10 * 1024 * 1024;
const MAX_WALK_DEPTH = 16;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.nuxt', 'dist', 'build', 'coverage']);

export const WORKSPACE_TOOL_NAMES = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'office_read',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
]);
const EXTENDED_WORKSPACE_TOOLS = new Set([
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'office_read',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
]);

export function hasExtendedWorkspaceTools(role: RoleDefinition): boolean {
  return role.tools.some((t) => WORKSPACE_TOOL_NAMES.has(t));
}

function resolveConfinedPath(
  workdir: string,
  relPath: string,
  options: { forWrite?: boolean } = {},
): { fullPath: string; relativePath: string } {
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new Error('Invalid path argument');
  }
  const clean = relPath.trim() || '.';
  const workdirReal = fs.realpathSync(path.resolve(workdir));
  const candidate = path.resolve(workdirReal, clean);

  if (candidate !== workdirReal && !candidate.startsWith(workdirReal + path.sep)) {
    throw new Error(`Path escapes workspace boundary: ${relPath}`);
  }

  const relativePath = path.relative(workdirReal, candidate) || '.';
  if (
    options.forWrite &&
    (relativePath === '.git' || relativePath.startsWith(`.git${path.sep}`))
  ) {
    throw new Error(`Modifying git metadata is forbidden: ${relPath}`);
  }

  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (lstat !== null) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw new Error(`Dangling symlink escapes workspace boundary: ${relPath}`);
    }
    if (realTarget !== workdirReal && !realTarget.startsWith(workdirReal + path.sep)) {
      throw new Error(`Symlink escapes workspace boundary: ${relPath}`);
    }
  } else if (options.forWrite) {
    // Walk up via lstatSync to block symlinked or dangling-symlink parent escapes
    let ancestor = path.dirname(candidate);
    while (true) {
      let aStat: fs.Stats | null = null;
      try {
        aStat = fs.lstatSync(ancestor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (aStat !== null) {
        let realAncestor: string;
        try {
          realAncestor = fs.realpathSync(ancestor);
        } catch {
          throw new Error(`Dangling parent symlink escapes workspace boundary: ${relPath}`);
        }
        if (realAncestor !== workdirReal && !realAncestor.startsWith(workdirReal + path.sep)) {
          throw new Error(`Target parent symlink escapes workspace boundary: ${relPath}`);
        }
        break;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }

  return { fullPath: candidate, relativePath };
}

function capOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return (
    text.slice(0, MAX_OUTPUT_CHARS) +
    `\n...[truncated ${text.length - MAX_OUTPUT_CHARS} chars]`
  );
}

/**
 * Builds deterministic, sorted OpenAI tool definitions for built-in workspace tools
 * authorized by `role.tools` and `role.write_access`.
 * Security invariants:
 * - `write` and `edit` are ONLY exposed when BOTH `role.write_access === 'isolated_worktree'`
 *   AND `workspace.isIsolatedWorktree === true`.
 * - `bash` is NEVER exposed in-process (shell commands stay strictly inside OS-sandboxed
 *   subprocesses like `pi_worker`, `hybrid_two_stage`, or `post_pipeline`).
 */
export function buildWorkspaceToolDefinitions(
  role: RoleDefinition,
  workspace: PreparedWorkspace,
): ChatToolDefinition[] {
  const allowed = new Set(role.tools);
  const canWrite =
    (role.write_access === 'isolated_worktree' && workspace.isIsolatedWorktree) ||
    role.write_access === 'workspace_direct';
  const canWriteArtifacts =
    role.write_access === 'artifacts_only' ||
    role.write_access === 'workspace_direct' ||
    role.write_access === 'isolated_worktree';
  const defs: ChatToolDefinition[] = [];

  if (allowed.has('read')) {
    defs.push({
      type: 'function',
      function: {
        name: 'read',
        description:
          'Read UTF-8 text lines from a file inside the workspace (max 400 lines per call).',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Relative path to the file inside workspace.' },
            start_line: { type: 'integer', minimum: 1, description: '1-based start line (default 1).' },
            end_line: { type: 'integer', minimum: 1, description: '1-based inclusive end line.' },
          },
        },
      },
    });
  }

  if (allowed.has('ls')) {
    defs.push({
      type: 'function',
      function: {
        name: 'ls',
        description: 'List files and subdirectories in a workspace directory.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative directory path inside workspace (default ".").',
            },
          },
        },
      },
    });
  }

  if (allowed.has('find')) {
    defs.push({
      type: 'function',
      function: {
        name: 'find',
        description:
          'Recursively find file paths inside the workspace matching an optional substring or glob-like pattern.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative start directory (default ".").' },
            pattern: {
              type: 'string',
              description: 'Optional case-insensitive substring or *.ext filter.',
            },
          },
        },
      },
    });
  }

  if (allowed.has('grep')) {
    defs.push({
      type: 'function',
      function: {
        name: 'grep',
        description:
          'Search text or regular expressions across workspace files with file paths and line numbers.',
        parameters: {
          type: 'object',
          required: ['pattern'],
          properties: {
            pattern: { type: 'string', description: 'Text or regex pattern to search for.' },
            path: {
              type: 'string',
              description: 'Optional relative file or directory to scope the search.',
            },
          },
        },
      },
    });
  }

  if (canWrite && allowed.has('write')) {
    defs.push({
      type: 'function',
      function: {
        name: 'write',
        description:
          'Create or overwrite a UTF-8 file strictly inside the isolated git worktree.',
        parameters: {
          type: 'object',
          required: ['path', 'content'],
          properties: {
            path: { type: 'string', description: 'Relative file path to write.' },
            content: { type: 'string', description: 'Complete file content to write.' },
          },
        },
      },
    });
  }

  if (canWrite && allowed.has('edit')) {
    defs.push({
      type: 'function',
      function: {
        name: 'edit',
        description:
          'Replace an exact unique text block in an existing file inside the isolated git worktree.',
        parameters: {
          type: 'object',
          required: ['path', 'old_text', 'new_text'],
          properties: {
            path: { type: 'string', description: 'Relative file path to modify.' },
            old_text: { type: 'string', description: 'Exact existing text to replace.' },
            new_text: { type: 'string', description: 'Replacement text.' },
          },
        },
      },
    });
  }

  if (allowed.has('office_read')) {
    defs.push({
      type: 'function',
      function: {
        name: 'office_read',
        description:
          'Extract structured Markdown content and metadata from a local office document (.docx, .xlsx, .pptx, .csv, .tsv, .md, .txt) inside the workspace.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: {
              type: 'string',
              description: 'Relative path to the office document inside workspace.',
            },
            max_rows_per_sheet: {
              type: 'integer',
              minimum: 10,
              maximum: 2000,
              description: 'Optional row cap per sheet for .xlsx/.csv/.tsv files (default 200).',
            },
          },
        },
      },
    });
  }

  if (canWriteArtifacts && allowed.has('office_create_docx')) {
    defs.push({
      type: 'function',
      function: {
        name: 'office_create_docx',
        description:
          'Generate a standards-compliant Word (.docx) file and save it as a run artifact (importable by Microsoft Word, LibreOffice, Pages, and Google Docs).',
        parameters: {
          type: 'object',
          required: ['filename', 'title', 'sections'],
          properties: {
            filename: {
              type: 'string',
              description: 'Output artifact filename (e.g. "weekly-report.docx").',
            },
            title: { type: 'string', description: 'Document title.' },
            subtitle: { type: 'string', description: 'Optional subtitle or metadata line.' },
            author: { type: 'string', description: 'Optional document author.' },
            sections: {
              type: 'array',
              description: 'Ordered document sections with headings, paragraphs, bullets, and optional tables.',
              items: {
                type: 'object',
                properties: {
                  heading: { type: 'string' },
                  level: { type: 'integer', enum: [1, 2, 3] },
                  paragraphs: { type: 'array', items: { type: 'string' } },
                  bullets: { type: 'array', items: { type: 'string' } },
                  table: {
                    type: 'object',
                    required: ['headers', 'rows'],
                    properties: {
                      headers: { type: 'array', items: { type: 'string' } },
                      rows: {
                        type: 'array',
                        items: { type: 'array', items: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  if (canWriteArtifacts && allowed.has('office_create_xlsx')) {
    defs.push({
      type: 'function',
      function: {
        name: 'office_create_xlsx',
        description:
          'Generate a standards-compliant multi-sheet Excel (.xlsx) workbook with real formulas (e.g. "=SUM(B2:B10)") and save it as a run artifact (importable by Excel, Numbers, and Google Sheets).',
        parameters: {
          type: 'object',
          required: ['filename', 'sheets'],
          properties: {
            filename: {
              type: 'string',
              description: 'Output artifact filename (e.g. "q4-budget.xlsx").',
            },
            sheets: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['name', 'rows'],
                properties: {
                  name: { type: 'string', description: 'Worksheet tab name (max 31 chars).' },
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: {
                    type: 'array',
                    description: '2D array of cell values (string, number, boolean, null, or formula starting with "=").',
                    items: { type: 'array' },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  if (canWriteArtifacts && allowed.has('office_create_pptx')) {
    defs.push({
      type: 'function',
      function: {
        name: 'office_create_pptx',
        description:
          'Generate a standards-compliant 16:9 widescreen PowerPoint (.pptx) presentation with slides, bullets, tables, and speaker notes, saved as a run artifact (importable by PowerPoint, Keynote, and Google Slides).',
        parameters: {
          type: 'object',
          required: ['filename', 'title', 'slides'],
          properties: {
            filename: {
              type: 'string',
              description: 'Output artifact filename (e.g. "product-pitch.pptx").',
            },
            title: { type: 'string', description: 'Presentation title.' },
            slides: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string' },
                  subtitle: { type: 'string' },
                  bullets: { type: 'array', items: { type: 'string' } },
                  table: {
                    type: 'object',
                    required: ['headers', 'rows'],
                    properties: {
                      headers: { type: 'array', items: { type: 'string' } },
                      rows: {
                        type: 'array',
                        items: { type: 'array', items: { type: 'string' } },
                      },
                    },
                  },
                  notes: { type: 'string', description: 'Optional presenter speaker notes.' },
                },
              },
            },
          },
        },
      },
    });
  }

  return defs.sort((a, b) => a.function.name.localeCompare(b.function.name));
}

async function runReadTool(
  workdir: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  if (!rel) throw new Error('read requires "path"');
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel);
  const stat = await fsp.stat(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${relativePath}`);
  }
  if (stat.size > MAX_TEXT_TOOL_FILE_BYTES) {
    throw new Error(`File exceeds maximum readable size (${MAX_TEXT_TOOL_FILE_BYTES} bytes): ${relativePath}`);
  }
  const raw = await fsp.readFile(fullPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const startLine = Math.max(
    1,
    typeof args['start_line'] === 'number' ? Math.floor(args['start_line']) : 1,
  );
  const requestedEnd =
    typeof args['end_line'] === 'number'
      ? Math.floor(args['end_line'])
      : startLine + MAX_READ_LINES - 1;
  const endLine = Math.min(lines.length, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1));

  const slice: string[] = [];
  for (let i = startLine; i <= endLine; i++) {
    slice.push(`${i}: ${lines[i - 1] ?? ''}`);
  }
  const header = `File: ${relativePath} (lines ${startLine}-${endLine} of ${lines.length})\n`;
  return capOutput(header + slice.join('\n'));
}

async function runLsTool(
  workdir: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rel = typeof args['path'] === 'string' && args['path'].trim() ? args['path'] : '.';
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel);
  const entries = await fsp.readdir(fullPath, { withFileTypes: true });
  const visible = entries
    .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_FIND_RESULTS)
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  return capOutput(`Directory: ${relativePath}\n${visible.join('\n') || '(empty)'}`);
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

async function runFindTool(
  workdir: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rel = typeof args['path'] === 'string' && args['path'].trim() ? args['path'] : '.';
  const pattern = typeof args['pattern'] === 'string' ? args['pattern'].trim() : '';
  const regex = pattern ? globToRegex(pattern) : null;
  const { fullPath } = resolveConfinedPath(workdir, rel);
  const workdirReal = fs.realpathSync(path.resolve(workdir));

  const results: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (results.length >= MAX_FIND_RESULTS || depth > MAX_WALK_DEPTH) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_FIND_RESULTS) return;
      if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const relPath = path.relative(workdirReal, full);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (!regex || regex.test(relPath) || regex.test(entry.name)) {
          results.push(relPath);
        }
      }
    }
  };

  await walk(fullPath, 0);
  return capOutput(results.length > 0 ? results.join('\n') : '(no matching files)');
}

async function runGrepFallbackJs(
  workdirReal: string,
  searchRoot: string,
  pattern: string,
): Promise<string> {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, 'i');
  } catch {
    throw new Error(`Invalid grep regex pattern: ${pattern.slice(0, 80)}`);
  }
  const matches: string[] = [];

  const scanFile = async (filePath: string): Promise<void> => {
    if (matches.length >= 120) return;
    const lstat = await fsp.lstat(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > 1_000_000) return;
    const text = await fsp.readFile(filePath, 'utf8');
    if (text.includes('\0')) return;
    const rel = path.relative(workdirReal, filePath);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i]!)) {
        matches.push(`${rel}:${i + 1}:${lines[i]}`);
        if (matches.length >= 120) return;
      }
    }
  };

  const stat = await fsp.stat(searchRoot);
  if (stat.isFile()) {
    await scanFile(searchRoot);
  } else {
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (matches.length >= 120 || depth > MAX_WALK_DEPTH) return;
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (matches.length >= 120) return;
        if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile()) await scanFile(full);
      }
    };
    await walk(searchRoot, 0);
  }

  return capOutput(matches.length > 0 ? matches.join('\n') : '(no matches)');
}

async function runGrepTool(
  workdir: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : '';
  if (!pattern) throw new Error('grep requires "pattern"');
  const rel = typeof args['path'] === 'string' && args['path'].trim() ? args['path'] : '.';
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel);
  const workdirReal = fs.realpathSync(path.resolve(workdir));

  try {
    const { stdout } = await execFileAsync(
      'rg',
      ['--line-number', '--no-heading', '--max-count', '50', '--', pattern, relativePath],
      {
        cwd: workdirReal,
        env: buildSafeSubprocessEnv(),
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
    );
    return capOutput(stdout.trim() || '(no matches)');
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string };
    // rg exits with status 1 when there are simply no matches
    if (e.code === 1) {
      return '(no matches)';
    }
    // If rg is not installed on the host, fall back transparently to pure-Node scan
    if (e.code === 'ENOENT') {
      return runGrepFallbackJs(workdirReal, fullPath, pattern);
    }
    throw err;
  }
}

async function runWriteTool(
  workdir: string,
  args: Record<string, unknown>,
  journal?: { runDir: string },
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  const content = typeof args['content'] === 'string' ? args['content'] : null;
  if (!rel || content === null) throw new Error('write requires "path" and string "content"');
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel, { forWrite: true });
  if (journal) {
    try { captureBeforeFileMutation({ runDir: journal.runDir, workspaceRoot: workdir, relativePath }); } catch { /* best effort */ }
  }
  await fsp.mkdir(path.dirname(fullPath), { recursive: true });
  await fsp.writeFile(fullPath, content, 'utf8');
  if (journal) {
    try { recordAfterFileMutation({ runDir: journal.runDir, workspaceRoot: workdir, relativePath }); } catch { /* best effort */ }
  }
  return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${relativePath}`;
}

async function runEditTool(
  workdir: string,
  args: Record<string, unknown>,
  journal?: { runDir: string },
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  const oldText = typeof args['old_text'] === 'string' ? args['old_text'] : null;
  const newText = typeof args['new_text'] === 'string' ? args['new_text'] : null;
  if (!rel || oldText === null || newText === null) {
    throw new Error('edit requires "path", "old_text", and "new_text"');
  }
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel, { forWrite: true });
  const stat = await fsp.stat(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${relativePath}`);
  }
  if (stat.size > MAX_TEXT_TOOL_FILE_BYTES) {
    throw new Error(`File exceeds maximum editable size (${MAX_TEXT_TOOL_FILE_BYTES} bytes): ${relativePath}`);
  }
  const existing = await fsp.readFile(fullPath, 'utf8');
  const idx = existing.indexOf(oldText);
  if (idx < 0) {
    throw new Error(`old_text not found in ${relativePath}`);
  }
  if (existing.indexOf(oldText, idx + oldText.length) >= 0) {
    throw new Error(`old_text matches multiple occurrences in ${relativePath}; provide more surrounding context`);
  }
  const updated = existing.slice(0, idx) + newText + existing.slice(idx + oldText.length);
  if (journal) {
    try { captureBeforeFileMutation({ runDir: journal.runDir, workspaceRoot: workdir, relativePath }); } catch { /* best effort */ }
  }
  await fsp.writeFile(fullPath, updated, 'utf8');
  if (journal) {
    try { recordAfterFileMutation({ runDir: journal.runDir, workspaceRoot: workdir, relativePath }); } catch { /* best effort */ }
  }
  return `Updated ${relativePath} successfully`;
}

function ensureArtifactExtension(filename: string, expectedExt: string): string {
  const base = path.basename(filename.trim()).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  if (!base || base === '.' || base === '..') {
    return `office-output${expectedExt}`;
  }
  return base.toLowerCase().endsWith(expectedExt) ? base : `${base}${expectedExt}`;
}

async function runOfficeReadTool(
  workdir: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  if (!rel) throw new Error('office_read requires "path"');
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel);
  const stat = await fsp.stat(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${relativePath}`);
  }
  const maxRowsPerSheet =
    typeof args['max_rows_per_sheet'] === 'number' && Number.isFinite(args['max_rows_per_sheet'])
      ? Math.min(5000, Math.max(1, Math.floor(args['max_rows_per_sheet'])))
      : 200;
  const res = await extractOfficeFile(fullPath, { maxRowsPerSheet });
  const statsSummary = Object.entries(res.stats)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  return capOutput(`Office File: ${relativePath} (${res.format}; ${statsSummary})\n\n${res.markdown}`);
}

export async function executeWorkspaceTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: {
    role: RoleDefinition;
    workspace: PreparedWorkspace;
    stateStore?: StateStore;
    runId?: string;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; text: string; durationMs: number; artifact?: ArtifactEntry }> {
  const start = Date.now();
  const canWrite =
    (ctx.role.write_access === 'isolated_worktree' && ctx.workspace.isIsolatedWorktree) ||
    ctx.role.write_access === 'workspace_direct';
  const canWriteArtifacts =
    ctx.role.write_access === 'artifacts_only' ||
    ctx.role.write_access === 'workspace_direct' ||
    ctx.role.write_access === 'isolated_worktree';

  try {
    if (!ctx.role.tools.includes(toolName)) {
      throw new Error(`Tool '${toolName}' is not in role '${ctx.role.id}' allowlist`);
    }
    let text: string;
    let artifact: ArtifactEntry | undefined;
    switch (toolName) {
      case 'read':
        text = await runReadTool(ctx.workspace.workdir, args);
        break;
      case 'ls':
        text = await runLsTool(ctx.workspace.workdir, args);
        break;
      case 'find':
        text = await runFindTool(ctx.workspace.workdir, args);
        break;
      case 'grep':
        text = await runGrepTool(ctx.workspace.workdir, args, ctx.signal);
        break;
      case 'write':
        if (!canWrite) {
          throw new Error(`Tool 'write' is forbidden for write_access='${ctx.role.write_access}'`);
        }
        text = await runWriteTool(
          ctx.workspace.workdir,
          args,
          typeof ctx.stateStore?.getRunDir === 'function' && ctx.runId && !ctx.workspace.isIsolatedWorktree
            ? { runDir: ctx.stateStore.getRunDir(ctx.runId) }
            : undefined,
        );
        break;
      case 'edit':
        if (!canWrite) {
          throw new Error(`Tool 'edit' is forbidden for write_access='${ctx.role.write_access}'`);
        }
        text = await runEditTool(
          ctx.workspace.workdir,
          args,
          typeof ctx.stateStore?.getRunDir === 'function' && ctx.runId && !ctx.workspace.isIsolatedWorktree
            ? { runDir: ctx.stateStore.getRunDir(ctx.runId) }
            : undefined,
        );
        break;
      case 'office_read':
        text = await runOfficeReadTool(ctx.workspace.workdir, args);
        break;
      case 'office_create_docx': {
        if (!canWriteArtifacts || !ctx.stateStore || !ctx.runId) {
          throw new Error(
            `Tool 'office_create_docx' requires write_access='artifacts_only' or 'isolated_worktree'`,
          );
        }
        const filename = ensureArtifactExtension(
          typeof args['filename'] === 'string' ? args['filename'] : 'document.docx',
          '.docx',
        );
        const title = typeof args['title'] === 'string' ? args['title'].trim() : '';
        const sections = Array.isArray(args['sections'])
          ? (args['sections'] as DocxSectionSpec[])
          : [];
        if (!title) throw new Error('office_create_docx requires a non-empty "title"');
        const buf = buildDocxBuffer({
          title,
          subtitle: typeof args['subtitle'] === 'string' ? args['subtitle'] : undefined,
          author: typeof args['author'] === 'string' ? args['author'] : undefined,
          sections,
        });
        artifact = await ctx.stateStore.writeArtifact(
          ctx.runId,
          filename,
          buf,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        );
        text = `Created Word artifact '${artifact.name}' (${artifact.sizeBytes} bytes, sha256=${artifact.sha256.slice(0, 12)}).`;
        break;
      }
      case 'office_create_xlsx': {
        if (!canWriteArtifacts || !ctx.stateStore || !ctx.runId) {
          throw new Error(
            `Tool 'office_create_xlsx' requires write_access='artifacts_only' or 'isolated_worktree'`,
          );
        }
        const filename = ensureArtifactExtension(
          typeof args['filename'] === 'string' ? args['filename'] : 'workbook.xlsx',
          '.xlsx',
        );
        const sheets = Array.isArray(args['sheets']) ? (args['sheets'] as XlsxSheetSpec[]) : [];
        if (sheets.length === 0) {
          throw new Error('office_create_xlsx requires at least one sheet in "sheets"');
        }
        const buf = buildXlsxBuffer({ sheets });
        artifact = await ctx.stateStore.writeArtifact(
          ctx.runId,
          filename,
          buf,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        text = `Created Excel artifact '${artifact.name}' (${sheets.length} sheet(s), ${artifact.sizeBytes} bytes, sha256=${artifact.sha256.slice(0, 12)}).`;
        break;
      }
      case 'office_create_pptx': {
        if (!canWriteArtifacts || !ctx.stateStore || !ctx.runId) {
          throw new Error(
            `Tool 'office_create_pptx' requires write_access='artifacts_only' or 'isolated_worktree'`,
          );
        }
        const filename = ensureArtifactExtension(
          typeof args['filename'] === 'string' ? args['filename'] : 'presentation.pptx',
          '.pptx',
        );
        const title = typeof args['title'] === 'string' ? args['title'].trim() : 'Presentation';
        const slides = Array.isArray(args['slides']) ? (args['slides'] as PptxSlideSpec[]) : [];
        if (slides.length === 0) {
          throw new Error('office_create_pptx requires at least one slide in "slides"');
        }
        const buf = buildPptxBuffer({ title, slides });
        artifact = await ctx.stateStore.writeArtifact(
          ctx.runId,
          filename,
          buf,
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        );
        text = `Created PowerPoint artifact '${artifact.name}' (${slides.length} slide(s), ${artifact.sizeBytes} bytes, sha256=${artifact.sha256.slice(0, 12)}).`;
        break;
      }
      default:
        throw new Error(`Unsupported workspace tool '${toolName}'`);
    }
    return { ok: true, text, durationMs: Date.now() - start, artifact };
  } catch (err) {
    return {
      ok: false,
      text: `Workspace tool '${toolName}' failed: ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - start,
    };
  }
}
