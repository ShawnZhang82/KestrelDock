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

    default:
      throw new Error(`Unsupported deterministic tool: '${toolName}'`);
  }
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
