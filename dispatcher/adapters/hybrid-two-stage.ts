import { spawn } from 'node:child_process';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRotatingLogStream, writeLogChunkWithBackpressure } from '../core/log-manager.js';
import { withSandboxCleanup } from '../platforms/sandbox-cleanup.js';
import { PolicyViolationError } from '../core/policy.js';
import type { StateStore } from '../core/state-store.js';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';

function killProcessGroup(pgid: number, graceMs = 2000): void {
  if (pgid <= 1) return;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // already dead
    }
  }, graceMs);
  timer.unref();
}

function validateSafeRelativePaths(workdir: string, paths?: string[]): string[] {
  if (!paths || paths.length === 0) return [];
  const base = path.resolve(workdir);
  const safe: string[] = [];
  for (const rel of paths) {
    if (rel.startsWith('-') || rel.includes('\0')) {
      throw new PolicyViolationError(
        'invalid_test_path',
        `Rejected unsafe test path argument: ${rel}`,
      );
    }
    const resolved = path.resolve(base, rel);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new PolicyViolationError(
        'invalid_test_path',
        `Test path escapes workspace boundary: ${rel}`,
      );
    }
    safe.push(rel);
  }
  return safe;
}

function isExecutableOnPath(bin: string): boolean {
  if (path.isAbsolute(bin)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const cand = path.join(dir, `${bin}${ext}`);
      try {
        fs.accessSync(cand, fs.constants.X_OK);
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

function findProjectVenvPytest(workdir: string, sourceWorkspace?: string): string | null {
  const roots = Array.from(new Set([workdir, ...(sourceWorkspace ? [sourceWorkspace] : [])]));
  const relCandidates =
    process.platform === 'win32'
      ? [
          path.join('.venv', 'Scripts', 'pytest.exe'),
          path.join('venv', 'Scripts', 'pytest.exe'),
        ]
      : [
          path.join('.venv', 'bin', 'pytest'),
          path.join('venv', 'bin', 'pytest'),
        ];
  for (const root of roots) {
    for (const rel of relCandidates) {
      const full = path.join(root, rel);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function hasUsableNpmTestScript(workdir: string): boolean {
  const pkgPath = path.join(workdir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
    const testScript = typeof pkg.scripts?.['test'] === 'string' ? pkg.scripts['test'].trim() : '';
    if (!testScript) return false;
    if (/no test specified/i.test(testScript)) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveAllowlistedTestCommand(
  ctx: WorkerExecutionContext,
): { command: string; args: string[]; display: string } {
  const profileKey = ctx.role.tool_command_profile ?? 'project_test';
  const profile = ctx.toolCommandProfiles?.[profileKey];
  if (!profile) {
    throw new PolicyViolationError(
      'command_profile_missing',
      `Test command profile '${profileKey}' is not configured in system.base.yaml`,
    );
  }

  const requestedKey =
    typeof ctx.request.inputs?.tool_args?.['command_profile'] === 'string'
      ? ctx.request.inputs.tool_args['command_profile']
      : undefined;

  let argv: string[] | undefined;
  let chosenKey = requestedKey;

  if (requestedKey) {
    argv = profile.commands[requestedKey];
    if (!argv || argv.length === 0) {
      throw new PolicyViolationError(
        'command_not_allowed',
        `Test command_profile '${requestedKey}' is not in allowlist [${Object.keys(profile.commands).join(', ')}]`,
      );
    }
  } else if (profile.allow_auto_detect) {
    const workdir = ctx.workspace.workdir;
    if (hasUsableNpmTestScript(workdir)) {
      chosenKey = 'node_npm_test';
      argv = profile.commands['node_npm_test'] ?? ['npm', 'test'];
    } else if (
      fs.existsSync(path.join(workdir, 'pyproject.toml')) ||
      fs.existsSync(path.join(workdir, 'pytest.ini'))
    ) {
      const basePytest = profile.commands['python_pytest'] ?? ['pytest', '-q'];
      const venvPytest = findProjectVenvPytest(workdir, ctx.workspace.sourcePath);
      if (venvPytest) {
        chosenKey = 'python_pytest';
        argv = [venvPytest, ...basePytest.slice(1)];
      } else if (isExecutableOnPath(basePytest[0] ?? 'pytest')) {
        chosenKey = 'python_pytest';
        argv = basePytest;
      }
    } else if (fs.existsSync(path.join(workdir, 'go.mod')) && isExecutableOnPath('go')) {
      chosenKey = 'go_test';
      argv = profile.commands['go_test'] ?? ['go', 'test', './...'];
    } else if (fs.existsSync(path.join(workdir, 'Cargo.toml')) && isExecutableOnPath('cargo')) {
      chosenKey = 'rust_cargo_test';
      argv = profile.commands['rust_cargo_test'] ?? ['cargo', 'test'];
    }
  }

  if (!argv || argv.length === 0) {
    throw new PolicyViolationError(
      'command_not_detected',
      `Could not auto-detect a test command for workspace ${ctx.workspace.workdir}; specify inputs.tool_args.command_profile from [${Object.keys(profile.commands).join(', ')}]`,
    );
  }

  const safePaths = validateSafeRelativePaths(
    ctx.workspace.workdir,
    ctx.request.inputs?.paths,
  );
  const finalArgs = [...argv.slice(1)];
  if (safePaths.length > 0) {
    if (chosenKey === 'node_npm_test') {
      finalArgs.push('--', ...safePaths);
    } else {
      finalArgs.push(...safePaths);
    }
  }

  const rawFilter =
    typeof ctx.request.inputs?.tool_args?.['test_filter'] === 'string'
      ? ctx.request.inputs.tool_args['test_filter'].trim()
      : '';
  if (rawFilter) {
    if (!/^[A-Za-z0-9._:/ -]{1,128}$/.test(rawFilter) || rawFilter.startsWith('-')) {
      throw new PolicyViolationError(
        'invalid_test_filter',
        `Rejected unsafe test_filter argument: ${rawFilter}`,
      );
    }
    if (chosenKey === 'node_test_runner') {
      finalArgs.push('--test-name-pattern', rawFilter);
    } else if (chosenKey === 'python_pytest') {
      finalArgs.push('-k', rawFilter);
    } else if (chosenKey === 'go_test') {
      finalArgs.push('-run', rawFilter);
    } else if (chosenKey === 'node_vitest' || chosenKey === 'node_jest') {
      finalArgs.push('-t', rawFilter);
    } else if (chosenKey === 'rust_cargo_test') {
      finalArgs.push(rawFilter);
    }
  }

  const command = argv[0]!;
  return {
    command,
    args: finalArgs,
    display: [command, ...finalArgs].join(' '),
  };
}

/**
 * Two-stage Tester adapter:
 * - Stage 1 (Deterministic, Zero Model): runs allowlisted test command inside
 *   `workspace_test_no_net` OS sandbox. If exit code === 0, succeeds immediately with 0 model calls.
 * - Stage 2 (On Failure Only): feeds truncated failure log into read-only failure adapter
 *   (`PiWorkerAdapter` without bash/write) to diagnose root causes and suggest fixes.
 */
export class HybridTwoStageAdapter implements WorkerAdapter {
  public readonly name = 'hybrid_two_stage' as const;
  public readonly kind = 'model' as const;
  private readonly stateStore: StateStore;
  private readonly failureAdapter: WorkerAdapter;
  private readonly gracefulKillMs: number;

  constructor(
    stateStore: StateStore,
    failureAdapter: WorkerAdapter,
    options: { gracefulKillMs?: number } = {},
  ) {
    this.stateStore = stateStore;
    this.failureAdapter = failureAdapter;
    this.gracefulKillMs = options.gracefulKillMs ?? 3000;
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const start = Date.now();
    const resolved = resolveAllowlistedTestCommand(ctx);

    ctx.onEvent({
      type: 'tester_stage1_start',
      command: resolved.display,
      sandboxProfile: ctx.role.sandbox_profile,
    });

    const wrapped = await ctx.platform.sandbox.wrapCommand(
      resolved.command,
      resolved.args,
      {
        profile: ctx.role.sandbox_profile,
        workdir: ctx.workspace.workdir,
        runDir: ctx.runDir,
      },
    );

    const workerLogPath = path.join(ctx.runDir, 'worker.log');
    const logStream = createRotatingLogStream(workerLogPath, {}, buildWorkerLogCallback(ctx));
    const outputChunks: string[] = [];

    const stage1 = await withSandboxCleanup(wrapped, () =>
      new Promise<{ code: number; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const child = spawn(wrapped.command, wrapped.args, {
          cwd: ctx.workspace.workdir,
          env: wrapped.env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const pid = child.pid ?? 0;
        const pgid = pid;
        if (pid > 0) ctx.onPid(pid, pgid);

        const onAbort = () => killProcessGroup(pgid, this.gracefulKillMs);
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort, { once: true });

        child.stdout.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          outputChunks.push(text);
          writeLogChunkWithBackpressure(logStream, child.stdout, text);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          outputChunks.push(text);
          writeLogChunkWithBackpressure(logStream, child.stderr, text);
        });

        child.on('error', (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          void logStream.endAndWait().then(
            () => reject(err),
            (logError: unknown) => reject(new AggregateError([err, logError], 'Worker and log stream failed')),
          );
        });

        child.on('close', (code, signal) => {
          ctx.signal.removeEventListener('abort', onAbort);
          void logStream.endAndWait().then(
            () => resolve({ code: code ?? 1, signal }),
            reject,
          );
        });
      },
    ));

    if (ctx.signal.aborted) {
      throw new Error('Tester Stage 1 execution aborted');
    }

    const fullLog = outputChunks.join('');
    const testLogArtifact = await this.stateStore.writeArtifact(
      ctx.runId,
      'test-output.log',
      fullLog || '(no test output)',
      'text/plain; charset=utf-8',
    );

    const stage1Ms = Date.now() - start;
    ctx.onEvent({
      type: 'tester_stage1_end',
      exitCode: stage1.code,
      passed: stage1.code === 0,
      durationMs: stage1Ms,
    });

    // FAST PATH: All tests green -> ZERO local model calls!
    if (stage1.code === 0) {
      const structuredResult: Record<string, unknown> = {
        passed: true,
        command: resolved.display,
        exit_code: 0,
        summary: `All tests passed (${resolved.display}) in ${stage1Ms}ms with zero model calls.`,
        failed_tests: [],
        root_causes: [],
        suggested_fixes: [],
      };
      return {
        rawText: fullLog,
        structuredResult,
        artifacts: [testLogArtifact],
        metrics: {
          runtimeMs: stage1Ms,
          turns: 1,
          toolCalls: 1,
          modelCalls: 0,
        },
        sandboxed: wrapped.sandboxed,
        sandboxType: wrapped.sandboxType,
      };
    }

    // STAGE 2: Tests failed -> invoke read-only failure analysis adapter (no bash/write!)
    ctx.onEvent({
      type: 'tester_stage2_start',
      failureAdapter: this.failureAdapter.name,
      exitCode: stage1.code,
    });

    const tailLimit = 14000;
    const clippedLog =
      fullLog.length > tailLimit
        ? `... [truncated ${fullLog.length - tailLimit} leading chars] ...\n${fullLog.slice(-tailLimit)}`
        : fullLog;

    const stage2Context = [
      ctx.prePipelineSummaryText,
      '## Stage 1 Deterministic Test Failure',
      `- Command: \`${resolved.display}\``,
      `- Exit Code: ${stage1.code}`,
      '',
      '### Test Output (Tail)',
      '```',
      clippedLog.trim() || '(empty output)',
      '```',
      '',
      'Investigate the root cause using your read-only tools and report:',
      `- passed: false`,
      `- command: "${resolved.display}"`,
      `- exit_code: ${stage1.code}`,
      '- exact failed_tests, root_causes (file path + line), and suggested_fixes.',
    ]
      .filter(Boolean)
      .join('\n');

    // Enforce read-only sandbox for Stage 2 LLM triage
    const stage2Role = {
      ...ctx.role,
      sandbox_profile: 'readonly_local_only' as const,
      write_access: 'none' as const,
    };

    const stage2Output = await this.failureAdapter.execute({
      ...ctx,
      role: stage2Role,
      prePipelineSummaryText: stage2Context,
    });

    ctx.onEvent({
      type: 'tester_stage2_end',
      turns: stage2Output.metrics.turns ?? 0,
      modelCalls: stage2Output.metrics.modelCalls ?? 0,
    });

    // If Stage 2 already returned structuredResult, normalize command/exit_code/passed facts
    const structured = stage2Output.structuredResult
      ? {
          ...stage2Output.structuredResult,
          passed: false,
          command: resolved.display,
          exit_code: stage1.code,
        }
      : undefined;

    return {
      rawText: stage2Output.rawText,
      structuredResult: structured,
      artifacts: [testLogArtifact, ...stage2Output.artifacts],
      metrics: {
        ...stage2Output.metrics,
        runtimeMs: Date.now() - start,
        toolCalls: 1 + (stage2Output.metrics.toolCalls ?? 0),
      },
      sandboxed: wrapped.sandboxed || stage2Output.sandboxed,
      sandboxType: `${wrapped.sandboxType} -> ${stage2Output.sandboxType}`,
    };
  }
}
