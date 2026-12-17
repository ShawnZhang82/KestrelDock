import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveAllowlistedTestCommand } from '../adapters/hybrid-two-stage.js';
import { PolicyViolationError } from './policy.js';
import { withSandboxCleanup } from '../platforms/sandbox-cleanup.js';
import type { StateStore } from './state-store.js';
import type { ArtifactEntry, WorkerExecutionContext } from './types.js';

const execFileAsync = promisify(execFile);

export interface PostPipelineOutcome {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  patchScopeOk: boolean;
  lintAndTestOk: boolean;
  changedFiles: string[];
  patchArtifactName: string | null;
  notes: string[];
  artifacts: ArtifactEntry[];
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const ALWAYS_FORBIDDEN_PATHS = [
  /^\.git(\/|$)/,
  /(^|\/)\.env(\.|$)/,
  /\.pem$/i,
  /\.key$/i,
];

const GOVERNANCE_PROTECTED_PATHS = ['roles', 'dispatcher/config'];

function matchesScope(fileRel: string, allowedScopes: string[]): boolean {
  const normFile = normalizeRel(fileRel);
  for (const rawScope of allowedScopes) {
    const scope = normalizeRel(rawScope);
    if (!scope || scope === '.') return true;
    if (normFile === scope || normFile.startsWith(`${scope}/`)) {
      return true;
    }
  }
  return false;
}

async function execGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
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

function parsePorcelainStatus(stdout: string): {
  changedFiles: string[];
  untrackedFiles: string[];
} {
  const changed = new Set<string>();
  const untracked: string[] = [];

  for (const rawLine of stdout.split('\n')) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePart = rawLine.slice(3).trim();
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (filePart.includes(' -> ')) {
      const [fromPath, toPath] = filePart.split(' -> ');
      if (fromPath) changed.add(normalizeRel(fromPath));
      if (toPath) changed.add(normalizeRel(toPath));
    } else if (filePart) {
      const norm = normalizeRel(filePart);
      changed.add(norm);
      if (status === '??') {
        untracked.push(norm);
      }
    }
  }

  return {
    changedFiles: Array.from(changed).sort(),
    untrackedFiles: untracked.sort(),
  };
}

/**
 * Generates a git-apply compatible unified diff for a newly created untracked file.
 */
function buildNewFileUnifiedDiff(workdir: string, relPath: string): string {
  const fullPath = path.join(workdir, relPath);
  const content = fs.readFileSync(fullPath, 'utf8');
  const lines = content.split('\n');
  const endsWithNewline = content.endsWith('\n');
  const bodyLines = endsWithNewline ? lines.slice(0, -1) : lines;
  const lineCount = bodyLines.length;

  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lineCount} @@`,
  ];
  const added = bodyLines.map((l) => `+${l}`);
  if (!endsWithNewline && lineCount > 0) {
    added.push('\\ No newline at end of file');
  }
  return `${[...header, ...added].join('\n')}\n`;
}

async function runPatchScopeCheck(
  ctx: WorkerExecutionContext,
  stateStore: StateStore,
): Promise<{
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  changedFiles: string[];
  patchArtifactName: string | null;
  artifacts: ArtifactEntry[];
  note: string;
}> {
  const workdir = ctx.workspace.workdir;
  const statusRes = await execGit(
    workdir,
    ['status', '--porcelain', '-uall'],
    ctx.signal,
  );
  if (!statusRes.ok) {
    return {
      ok: false,
      errorCode: 'patch_scope_error',
      errorMessage: `git status failed in worktree: ${statusRes.stderr}`,
      changedFiles: [],
      patchArtifactName: null,
      artifacts: [],
      note: 'git status failed',
    };
  }

  // Filter out cloned dependency directories if any stray status appeared
  const parsed = parsePorcelainStatus(statusRes.stdout);
  const changedFiles = parsed.changedFiles.filter(
    (f) =>
      !f.startsWith('node_modules/') &&
      f !== 'node_modules' &&
      !f.startsWith('.venv/') &&
      !f.startsWith('venv/'),
  );
  const untrackedFiles = parsed.untrackedFiles.filter(
    (f) =>
      !f.startsWith('node_modules/') &&
      f !== 'node_modules' &&
      !f.startsWith('.venv/') &&
      !f.startsWith('venv/'),
  );

  // Build unified patch (tracked diff + new untracked files)
  const trackedDiff = await execGit(workdir, ['diff', 'HEAD'], ctx.signal);
  const patchParts: string[] = [];
  if (trackedDiff.stdout.trim().length > 0) {
    patchParts.push(
      trackedDiff.stdout.endsWith('\n') ? trackedDiff.stdout : `${trackedDiff.stdout}\n`,
    );
  }
  for (const newFile of untrackedFiles) {
    try {
      patchParts.push(buildNewFileUnifiedDiff(workdir, newFile));
    } catch {
      // Skip unreadable/binary untracked files
    }
  }
  const patchText = patchParts.join('');

  const artifacts: ArtifactEntry[] = [];
  let patchArtifactName: string | null = null;
  if (patchText.length > 0) {
    const patchArt = await stateStore.writeArtifact(
      ctx.runId,
      'patch.diff',
      patchText,
      'text/x-diff; charset=utf-8',
    );
    artifacts.push(patchArt);
    patchArtifactName = patchArt.name;
  }

  const changedArt = await stateStore.writeArtifact(
    ctx.runId,
    'changed-files.json',
    JSON.stringify({ changed_files: changedFiles }, null, 2),
    'application/json; charset=utf-8',
  );
  artifacts.push(changedArt);

  // Validate security & focus scope boundaries
  const allowedPaths = ctx.request.inputs?.paths;
  const violations: string[] = [];

  for (const file of changedFiles) {
    if (file.includes('..')) {
      violations.push(`${file} (path traversal)`);
      continue;
    }
    if (ALWAYS_FORBIDDEN_PATHS.some((re) => re.test(file))) {
      violations.push(`${file} (sensitive protected file)`);
      continue;
    }
    if (
      GOVERNANCE_PROTECTED_PATHS.some((gp) => file === gp || file.startsWith(`${gp}/`)) &&
      (!allowedPaths || !matchesScope(file, allowedPaths))
    ) {
      violations.push(`${file} (governance config not in explicit focus paths)`);
      continue;
    }
    if (allowedPaths && allowedPaths.length > 0 && !matchesScope(file, allowedPaths)) {
      violations.push(`${file} (outside allowed focus paths: [${allowedPaths.join(', ')}])`);
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      errorCode: 'patch_scope_violation',
      errorMessage: `Patch modified out-of-scope or protected files: ${violations.join('; ')}`,
      changedFiles,
      patchArtifactName,
      artifacts,
      note: `Scope check FAILED: ${violations.join('; ')}`,
    };
  }

  return {
    ok: true,
    changedFiles,
    patchArtifactName,
    artifacts,
    note: `Scope check passed (${changedFiles.length} file(s) changed, ${patchText.length} diff bytes).`,
  };
}

async function runProjectLintAndTest(
  ctx: WorkerExecutionContext,
  stateStore: StateStore,
): Promise<{
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  artifacts: ArtifactEntry[];
  note: string;
}> {
  let resolved: { command: string; args: string[]; display: string };
  try {
    // Do NOT pass focus source paths as test files unless caller explicitly picked a test command_profile
    const explicitProfile =
      typeof ctx.request.inputs?.tool_args?.['command_profile'] === 'string';
    resolved = resolveAllowlistedTestCommand({
      ...ctx,
      request: {
        ...ctx.request,
        inputs: {
          ...ctx.request.inputs,
          paths: explicitProfile
            ? (ctx.request.inputs?.tool_args?.['test_paths'] as string[] | undefined)
            : undefined,
        },
      },
    });
  } catch (err) {
    if (err instanceof PolicyViolationError && err.code === 'command_not_detected') {
      return {
        ok: true,
        artifacts: [],
        note: 'No standard project test harness detected; skipped project_lint_and_test.',
      };
    }
    return {
      ok: false,
      errorCode: err instanceof PolicyViolationError ? err.code : 'post_pipeline_failed',
      errorMessage: err instanceof Error ? err.message : String(err),
      artifacts: [],
      note: `Test command resolution failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const wrapped = await ctx.platform.sandbox.wrapCommand(
    resolved.command,
    resolved.args,
    {
      profile: 'worktree_rw_no_net',
      workdir: ctx.workspace.workdir,
      runDir: ctx.runDir,
    },
  );

  const chunks: string[] = [];
  const exitCode = await withSandboxCleanup(wrapped, () =>
    new Promise<number>((resolve, reject) => {
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: ctx.workspace.workdir,
      env: wrapped.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pgid = child.pid ?? 0;
    if (pgid > 0) ctx.onPid(pgid, pgid);

    const onAbort = () => {
      if (pgid > 1) {
        try {
          process.kill(-pgid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
    child.on('error', (err) => {
      ctx.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      ctx.signal.removeEventListener('abort', onAbort);
      resolve(code ?? 1);
    });
    }));

  const outputText = chunks.join('');
  const art = await stateStore.writeArtifact(
    ctx.runId,
    'post-check.log',
    `$ ${resolved.display}\n\n${outputText}`,
    'text/plain; charset=utf-8',
  );

  if (exitCode !== 0) {
    return {
      ok: false,
      errorCode: 'post_pipeline_failed',
      errorMessage: `Post-check command '${resolved.display}' failed with exit code ${exitCode}`,
      artifacts: [art],
      note: `Post-check FAILED (${resolved.display}, exit ${exitCode}).`,
    };
  }

  return {
    ok: true,
    artifacts: [art],
    note: `Post-check PASSED (${resolved.display}).`,
  };
}

export async function runPostPipeline(
  ctx: WorkerExecutionContext,
  stateStore: StateStore,
): Promise<PostPipelineOutcome> {
  const artifacts: ArtifactEntry[] = [];
  const notes: string[] = [];
  let patchScopeOk = true;
  let lintAndTestOk = true;
  let changedFiles: string[] = [];
  let patchArtifactName: string | null = null;

  for (const step of ctx.role.post_pipeline) {
    stateStore.appendEvent(ctx.runId, 'post_pipeline_start', { tool: step.tool });

    if (step.tool === 'patch_scope_check') {
      const res = await runPatchScopeCheck(ctx, stateStore);
      artifacts.push(...res.artifacts);
      changedFiles = res.changedFiles;
      patchArtifactName = res.patchArtifactName;
      patchScopeOk = res.ok;
      notes.push(res.note);
      stateStore.appendEvent(ctx.runId, 'post_pipeline_end', {
        tool: step.tool,
        ok: res.ok,
        changedCount: res.changedFiles.length,
      });
      if (!res.ok) {
        return {
          ok: false,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
          patchScopeOk: false,
          lintAndTestOk: false,
          changedFiles,
          patchArtifactName,
          notes,
          artifacts,
        };
      }
    } else if (step.tool === 'project_lint_and_test') {
      const res = await runProjectLintAndTest(ctx, stateStore);
      artifacts.push(...res.artifacts);
      lintAndTestOk = res.ok;
      notes.push(res.note);
      stateStore.appendEvent(ctx.runId, 'post_pipeline_end', {
        tool: step.tool,
        ok: res.ok,
      });
      if (!res.ok) {
        return {
          ok: false,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
          patchScopeOk,
          lintAndTestOk: false,
          changedFiles,
          patchArtifactName,
          notes,
          artifacts,
        };
      }
    } else {
      throw new Error(`Unsupported post_pipeline tool: '${step.tool}'`);
    }
  }

  return {
    ok: true,
    patchScopeOk,
    lintAndTestOk,
    changedFiles,
    patchArtifactName,
    notes,
    artifacts,
  };
}
