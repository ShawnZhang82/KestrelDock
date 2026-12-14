import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChatToolDefinition, PreparedWorkspace, RoleDefinition } from '../core/types.js';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 32_768;
const MAX_READ_LINES = 400;
const MAX_FIND_RESULTS = 200;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.nuxt', 'dist', 'build', 'coverage']);

export const WORKSPACE_TOOL_NAMES = new Set(['read', 'ls', 'find', 'grep', 'write', 'edit']);
const EXTENDED_WORKSPACE_TOOLS = new Set(['ls', 'find', 'grep', 'write', 'edit']);

export function hasExtendedWorkspaceTools(role: RoleDefinition): boolean {
  return role.tools.some((t) => EXTENDED_WORKSPACE_TOOLS.has(t));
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

  if (fs.existsSync(candidate)) {
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== workdirReal && !realTarget.startsWith(workdirReal + path.sep)) {
      throw new Error(`Symlink escapes workspace boundary: ${relPath}`);
    }
  } else if (options.forWrite) {
    // Walk up to nearest existing ancestor to block symlinked parent escape
    let ancestor = path.dirname(candidate);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      const realAncestor = fs.realpathSync(ancestor);
      if (realAncestor !== workdirReal && !realAncestor.startsWith(workdirReal + path.sep)) {
        throw new Error(`Target parent symlink escapes workspace boundary: ${relPath}`);
      }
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
    role.write_access === 'isolated_worktree' && workspace.isIsolatedWorktree;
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
  const walk = async (dir: string): Promise<void> => {
    if (results.length >= MAX_FIND_RESULTS) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_FIND_RESULTS) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const relPath = path.relative(workdirReal, full);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        if (!regex || regex.test(relPath) || regex.test(entry.name)) {
          results.push(relPath);
        }
      }
    }
  };

  await walk(fullPath);
  return capOutput(results.length > 0 ? results.join('\n') : '(no matching files)');
}

async function runGrepFallbackJs(
  workdirReal: string,
  searchRoot: string,
  pattern: string,
): Promise<string> {
  const regex = new RegExp(pattern, 'i');
  const matches: string[] = [];

  const scanFile = async (filePath: string): Promise<void> => {
    if (matches.length >= 120) return;
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size > 1_000_000) return;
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
    const walk = async (dir: string): Promise<void> => {
      if (matches.length >= 120) return;
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (matches.length >= 120) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) await scanFile(full);
      }
    };
    await walk(searchRoot);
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
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  const content = typeof args['content'] === 'string' ? args['content'] : null;
  if (!rel || content === null) throw new Error('write requires "path" and string "content"');
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel, { forWrite: true });
  await fsp.mkdir(path.dirname(fullPath), { recursive: true });
  await fsp.writeFile(fullPath, content, 'utf8');
  return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${relativePath}`;
}

async function runEditTool(
  workdir: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rel = typeof args['path'] === 'string' ? args['path'] : '';
  const oldText = typeof args['old_text'] === 'string' ? args['old_text'] : null;
  const newText = typeof args['new_text'] === 'string' ? args['new_text'] : null;
  if (!rel || oldText === null || newText === null) {
    throw new Error('edit requires "path", "old_text", and "new_text"');
  }
  const { fullPath, relativePath } = resolveConfinedPath(workdir, rel, { forWrite: true });
  const existing = await fsp.readFile(fullPath, 'utf8');
  const idx = existing.indexOf(oldText);
  if (idx < 0) {
    throw new Error(`old_text not found in ${relativePath}`);
  }
  if (existing.indexOf(oldText, idx + oldText.length) >= 0) {
    throw new Error(`old_text matches multiple occurrences in ${relativePath}; provide more surrounding context`);
  }
  const updated = existing.slice(0, idx) + newText + existing.slice(idx + oldText.length);
  await fsp.writeFile(fullPath, updated, 'utf8');
  return `Updated ${relativePath} successfully`;
}

export async function executeWorkspaceTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: {
    role: RoleDefinition;
    workspace: PreparedWorkspace;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; text: string; durationMs: number }> {
  const start = Date.now();
  const canWrite =
    ctx.role.write_access === 'isolated_worktree' && ctx.workspace.isIsolatedWorktree;

  try {
    if (!ctx.role.tools.includes(toolName)) {
      throw new Error(`Tool '${toolName}' is not in role '${ctx.role.id}' allowlist`);
    }
    let text: string;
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
        text = await runWriteTool(ctx.workspace.workdir, args);
        break;
      case 'edit':
        if (!canWrite) {
          throw new Error(`Tool 'edit' is forbidden for write_access='${ctx.role.write_access}'`);
        }
        text = await runEditTool(ctx.workspace.workdir, args);
        break;
      default:
        throw new Error(`Unsupported workspace tool '${toolName}'`);
    }
    return { ok: true, text, durationMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      text: `Workspace tool '${toolName}' failed: ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - start,
    };
  }
}
