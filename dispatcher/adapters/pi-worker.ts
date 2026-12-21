import { spawn } from 'node:child_process';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { appendRotatingLog, createRotatingLogStream, writeLogChunkWithBackpressure } from '../core/log-manager.js';
import { withSandboxCleanup } from '../platforms/sandbox-cleanup.js';
import readline from 'node:readline';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import type { StateStore } from '../core/state-store.js';
import type { GenericAgentAdapter } from './generic-agent.js';
import type {
  ReasoningMode,
  TaskMetrics,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';

/**
 * Resolves whether an external CLI executable (such as `pi`) exists and is runnable.
 */
export function resolveExecutable(binName: string): string | null {
  const trimmed = binName.trim();
  if (!trimmed) return null;

  const isExecutableFile = (filePath: string): boolean => {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return false;
      if (process.platform === 'win32') return true;
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const abs = path.resolve(trimmed);
    return isExecutableFile(abs) ? abs : null;
  }

  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, trimmed + ext);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function mapThinkingFlag(mode: ReasoningMode): string {
  switch (mode) {
    case 'off':
      return 'off';
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
  }
}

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
      // Already exited
    }
  }, graceMs);
  timer.unref();
}

interface PiMessageContentBlock {
  type?: string;
  text?: string;
  name?: string;
}

interface PiJsonEvent {
  type?: string;
  toolName?: string;
  message?: {
    role?: string;
    stopReason?: string;
    content?: PiMessageContentBlock[];
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      reasoning?: number;
      totalTokens?: number;
    };
  };
}

/**
 * Executes a role inside an isolated `pi` CLI subprocess:
 * - Dynamically generates ephemeral `models.json` inside `runs/<run_id>/pi-agent`
 *   bound to the resolved InferenceBackend + CapabilityBinding (zero coupling to ~/.pi/agent).
 * - Disables all global extensions, MCP servers, auto-discovered skills, context files, and sessions.
 * - Wraps execution inside OS PlatformProvider.sandbox (macOS Seatbelt / Linux bwrap).
 * - Tracks PGID for deterministic process-group teardown on timeout/cancel/crash.
 */
export class PiWorkerAdapter implements WorkerAdapter {
  public readonly name = 'pi_worker' as const;
  public readonly kind = 'model' as const;
  private readonly stateStore: StateStore;
  private readonly piBinary: string;
  private readonly gracefulKillMs: number;
  private readonly fallbackAdapter?: GenericAgentAdapter;

  constructor(
    stateStore: StateStore,
    options: {
      piBinary?: string;
      gracefulKillMs?: number;
      fallbackAdapter?: GenericAgentAdapter;
    } = {},
  ) {
    this.stateStore = stateStore;
    this.piBinary = options.piBinary ?? process.env['KESTRELDOCK_PI_BIN'] ?? 'pi';
    this.gracefulKillMs = options.gracefulKillMs ?? 3000;
    this.fallbackAdapter = options.fallbackAdapter;
  }

  public getRuntimeStatus(): {
    binary: string;
    available: boolean;
    resolvedPath: string | null;
    fallbackEnabled: boolean;
  } {
    const resolvedPath = resolveExecutable(this.piBinary);
    return {
      binary: this.piBinary,
      available: resolvedPath !== null,
      resolvedPath,
      fallbackEnabled: Boolean(this.fallbackAdapter),
    };
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    if (!ctx.backend || !ctx.capability) {
      throw new Error(
        `PiWorkerAdapter requires a resolved InferenceBackend and CapabilityBinding for role '${ctx.role.name}'`,
      );
    }

    // Primary path: prefer `pi` CLI inside OS sandbox; if missing, auto-fallback to built-in generic_agent
    const resolvedPi = resolveExecutable(this.piBinary);
    if (!resolvedPi) {
      if (this.fallbackAdapter) {
        const msg = `[pi_worker] External worker binary '${this.piBinary}' not found on PATH; automatically falling back to built-in generic_agent with workspace-scoped tools.\n`;
        await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), msg, 'utf8', {}, buildWorkerLogCallback(ctx));
        ctx.onEvent({
          type: 'worker_fallback',
          from: 'pi_worker',
          to: 'generic_agent',
          reason: 'pi_binary_not_found',
          binary: this.piBinary,
        });
        return this.fallbackAdapter.execute(ctx, {
          enableWorkspaceTools: true,
          fallbackFrom: 'pi_worker',
        });
      }
      throw new Error(
        `External worker binary '${this.piBinary}' not found on PATH and no fallback adapter is configured`,
      );
    }

    // If a pi_worker role also explicitly binds external MCP tools, delegate to generic_agent
    // since pi runs with --no-mcp for sandbox isolation.
    if (ctx.role.mcp_tools && ctx.role.mcp_tools.length > 0 && this.fallbackAdapter) {
      const msg = `[pi_worker] Role '${ctx.role.id}' binds external MCP tools; delegating to generic_agent (with workspace tools + MCP pool) because pi runs with --no-mcp.\n`;
      await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), msg, 'utf8', {}, buildWorkerLogCallback(ctx));
      ctx.onEvent({
        type: 'worker_fallback',
        from: 'pi_worker',
        to: 'generic_agent',
        reason: 'role_uses_mcp_tools',
      });
      return this.fallbackAdapter.execute(ctx, {
        enableWorkspaceTools: true,
        fallbackFrom: 'pi_worker_mcp',
      });
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });

    // Write isolated ephemeral pi agent config pointing strictly to the resolved backend.
    // When loopbackProxy is attached, route through 127.0.0.1:<ephemeralPort> with a per-run
    // random token so real cloud API keys never touch disk, no_net OS sandboxing stays intact,
    // and mid-run 429/5xx key/model failover happens transparently without restarting `pi`.
    const agentDir = path.join(ctx.runDir, 'pi-agent');
    await fsp.mkdir(agentDir, { recursive: true });
    let proxySession: Awaited<ReturnType<NonNullable<WorkerExecutionContext['loopbackProxy']>['registerRunSession']>> | null = null;
    if (ctx.loopbackProxy) {
      proxySession = await ctx.loopbackProxy.registerRunSession({
        runId: ctx.runId,
        routedBackend: ctx.backend,
        defaultModelId: ctx.capability.model_id,
        defaultReasoningMode: ctx.capability.reasoning_mode,
        defaultMaxOutputTokens: ctx.capability.max_output_tokens,
        signal: ctx.signal,
        onFailover: (ev) => {
          ctx.onEvent({ type: 'backend_failover', ...ev });
        },
      });
    }
    try {
    const effectiveBaseUrl = proxySession ? proxySession.baseUrl : ctx.backend.baseUrl;
    const effectiveApiKey = proxySession ? proxySession.apiKey : (ctx.backend.apiKey || 'kestreldock-local');
    const modelsJson = {
      providers: {
        kestreldock: {
          baseUrl: effectiveBaseUrl,
          api: 'openai-completions',
          apiKey: effectiveApiKey,
          models: [
            {
              id: ctx.capability.model_id,
              name: `${ctx.capability.model_id} (${ctx.backend.name})`,
              reasoning: true,
              input: ['text'],
              contextWindow: ctx.capability.max_context_tokens,
              maxTokens: ctx.capability.max_output_tokens,
            },
          ],
        },
      },
    };
    const modelsConfigPath = path.join(agentDir, 'models.json');
    await fsp.writeFile(modelsConfigPath, JSON.stringify(modelsJson, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') await fsp.chmod(modelsConfigPath, 0o600);

    const piArgs: string[] = [
      '--agent-dir',
      agentDir,
      '--provider',
      'kestreldock',
      '--model',
      ctx.capability.model_id,
      '--thinking',
      mapThinkingFlag(ctx.capability.reasoning_mode),
      '--no-session',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--no-themes',
      '--no-approve',
      '--mode',
      'json',
    ];

    if (ctx.role.tools.length > 0) {
      piArgs.push('--tools', ctx.role.tools.join(','));
    } else {
      piArgs.push('--no-tools');
    }

    piArgs.push('--system-prompt', frozen.systemPrompt, '-p', frozen.userPrompt);

    let allowLoopbackPort: number | undefined;
    if (proxySession) {
      allowLoopbackPort = proxySession.port;
    } else if (ctx.backend.isLocal) {
      try {
        const parsed = new URL(ctx.backend.baseUrl);
        if (parsed.port) {
          allowLoopbackPort = Number.parseInt(parsed.port, 10);
        } else {
          allowLoopbackPort = parsed.protocol === 'https:' ? 443 : 80;
        }
      } catch {
        allowLoopbackPort = undefined;
      }
    }

    const wrapped = await ctx.platform.sandbox.wrapCommand(this.piBinary, piArgs, {
      profile: ctx.role.sandbox_profile,
      workdir: ctx.workspace.workdir,
      runDir: ctx.runDir,
      ...(allowLoopbackPort ? { allowLoopbackPort } : {}),
      env: {
        PI_OFFLINE: '1',
        PI_CODING_AGENT_DIR: agentDir,
      },
    });

    const workerLogPath = path.join(ctx.runDir, 'worker.log');
    const logStream = createRotatingLogStream(workerLogPath, {}, buildWorkerLogCallback(ctx));

    let turns = 0;
    let toolCalls = 0;
    let modelCalls = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    let finalAssistantText = '';
    let maxTurnsExceeded = false;
    const observedTools: string[] = [];
    const collectedSnippets: string[] = [];
    const stderrChunks: string[] = [];

    const exitResult = await withSandboxCleanup(wrapped, () =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const child = spawn(wrapped.command, wrapped.args, {
          cwd: ctx.workspace.workdir,
          env: wrapped.env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const pid = child.pid ?? 0;
        const pgid = pid;
        if (pid > 0) {
          ctx.onPid(pid, pgid);
        }

        const onAbort = () => {
          killProcessGroup(pgid, this.gracefulKillMs);
        };
        if (ctx.signal.aborted) {
          onAbort();
        } else {
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        const rl = readline.createInterface({ input: child.stdout });
        rl.on('error', () => {
          // A failed log destination can destroy stdout while readline holds a
          // partial line. Route that terminal input failure through the existing
          // child-close / logStream.endAndWait rejection path.
          if (!ctx.signal.aborted) killProcessGroup(pgid, this.gracefulKillMs);
        });
        rl.on('line', (line) => {
          writeLogChunkWithBackpressure(logStream, child.stdout, `${line}\n`);
          if (!line.trim().startsWith('{')) return;
          try {
            const ev = JSON.parse(line) as PiJsonEvent;
            if (ev.type === 'turn_start') {
              turns += 1;
              ctx.onEvent({ type: 'pi_turn_start', turn: turns });
              if (turns > ctx.role.max_turns) {
                maxTurnsExceeded = true;
                ctx.onEvent({
                  type: 'pi_max_turns_exceeded',
                  turn: turns,
                  maxTurns: ctx.role.max_turns,
                });
                killProcessGroup(pgid, this.gracefulKillMs);
              }
            } else if (ev.type === 'tool_execution_start') {
              toolCalls += 1;
              const toolName = ev.toolName ?? 'unknown';
              if (observedTools.length < 40) {
                observedTools.push(`turn ${turns}: ${toolName}`);
              }
              ctx.onEvent({ type: 'pi_tool_call', tool: toolName });
            } else if (
              ev.type === 'message_end' &&
              ev.message?.role === 'assistant'
            ) {
              modelCalls += 1;
              const u = ev.message.usage;
              if (u) {
                const inputTok = (u.input ?? 0) + (u.cacheRead ?? 0);
                promptTokens += inputTok;
                completionTokens += u.output ?? 0;
                cachedTokens += u.cacheRead ?? 0;
                reasoningTokens += u.reasoning ?? 0;
              }
              if (Array.isArray(ev.message.content)) {
                const textParts = ev.message.content
                  .filter((c) => c.type === 'text' && typeof c.text === 'string')
                  .map((c) => c.text as string);
                if (textParts.length > 0) {
                  finalAssistantText = textParts.join('\n').trim();
                  if (finalAssistantText && collectedSnippets.length < 8) {
                    collectedSnippets.push(finalAssistantText.slice(0, 1200));
                  }
                }
              }
            }
          } catch {
            // Non-JSON line logged as-is
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          stderrChunks.push(text);
          writeLogChunkWithBackpressure(logStream, child.stderr, `[stderr] ${text}`);
        });

        child.on('error', (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          rl.close();
          void logStream.endAndWait().then(
            () => reject(err),
            (logError: unknown) => reject(new AggregateError([err, logError], 'Pi worker and log stream failed')),
          );
        });

        child.on('close', (code, signal) => {
          ctx.signal.removeEventListener('abort', onAbort);
          rl.close();
          void logStream.endAndWait().then(
            () => resolve({ code, signal }),
            reject,
          );
        });
      },
    ));

    if (ctx.signal.aborted) {
      throw new Error('Worker execution aborted');
    }

    // When pi hits max_turns before emitting its final response, gracefully synthesize
    // a final report from the observations already collected instead of discarding the run.
    let synthesizedAfterMaxTurns = false;
    if (maxTurnsExceeded) {
      try {
        const traceSummary = [
          `Original Task: ${ctx.request.task}`,
          `Workspace: ${ctx.workspace.workdir}`,
          observedTools.length > 0 ? `Tool calls executed (${toolCalls} total):\n- ${observedTools.join('\n- ')}` : '',
          collectedSnippets.length > 0
            ? `Intermediate assistant notes:\n${collectedSnippets.join('\n---\n')}`
            : '',
          ctx.prePipelineSummaryText ? `Pre-pipeline context:\n${ctx.prePipelineSummaryText.slice(0, 4000)}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        const synthResp = await ctx.backend.chatCompletion(
          {
            model: ctx.capability.model_id,
            messages: [
              { role: 'system', content: frozen.systemPrompt },
              {
                role: 'user',
                content:
                  `Your tool-call budget (${ctx.role.max_turns} turns) was reached before a final summary was written. ` +
                  `Synthesize the best possible concise final report now based strictly on the evidence observed so far (do not invent unread paths or facts; note any remaining gaps under Open Questions).\n\n${traceSummary}`,
              },
            ],
            reasoningMode: 'off',
            maxTokens: ctx.capability.max_output_tokens,
            temperature: 0.1,
          },
          ctx.signal,
        );
        modelCalls += 1;
        promptTokens += synthResp.usage.promptTokens;
        completionTokens += synthResp.usage.completionTokens;
        cachedTokens += synthResp.usage.cachedTokens;
        reasoningTokens += synthResp.usage.reasoningTokens;
        if (synthResp.content.trim()) {
          finalAssistantText = synthResp.content.trim();
          synthesizedAfterMaxTurns = true;
          ctx.onEvent({
            type: 'pi_max_turns_synthesized',
            turns,
            maxTurns: ctx.role.max_turns,
            toolCalls,
          });
          await fsp.appendFile(
            workerLogPath,
            `[pi_worker] max_turns (${ctx.role.max_turns}) reached -> gracefully synthesized final report (${finalAssistantText.length} chars)\n`,
            'utf8',
          );
        }
      } catch (synthErr) {
        await fsp.appendFile(
          workerLogPath,
          `[pi_worker] max_turns synthesis fallback failed: ${synthErr instanceof Error ? synthErr.message : String(synthErr)}\n`,
          'utf8',
        );
      }
    }

    const reportArtifact = await this.stateStore.writeArtifact(
      ctx.runId,
      'report.md',
      finalAssistantText || '(empty assistant response)',
      'text/markdown; charset=utf-8',
    );

    if (maxTurnsExceeded && !synthesizedAfterMaxTurns) {
      throw new Error(
        `pi worker exceeded max_turns (${ctx.role.max_turns}) before completing final response [max_turns_exceeded]`,
      );
    }

    if (!finalAssistantText.trim()) {
      const stderrSummary = stderrChunks.join('').trim().slice(0, 500);
      throw new Error(
        `pi worker produced an empty assistant response (exit=${exitResult.code ?? 'null'}, signal=${exitResult.signal ?? 'none'})${stderrSummary ? `: ${stderrSummary}` : ''}`,
      );
    }

    if (exitResult.code !== 0 && !finalAssistantText) {
      const stderrSummary = stderrChunks.join('').trim().slice(0, 500);
      throw new Error(
        `pi worker exited with code ${exitResult.code ?? 'null'} (signal ${exitResult.signal ?? 'none'}): ${stderrSummary}`,
      );
    }

    const cacheHitRatio =
      promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(4)) : 0;

    const metrics: TaskMetrics = {
      runtimeMs: Date.now() - start,
      turns,
      toolCalls,
      modelCalls,
      promptTokens,
      completionTokens,
      cachedTokens,
      reasoningTokens,
      cacheHitRatio,
    };

    return {
      rawText: finalAssistantText,
      artifacts: [reportArtifact],
      metrics,
      sandboxed: wrapped.sandboxed,
      sandboxType: wrapped.sandboxType,
    };
    } finally {
      proxySession?.release();
    }
  }
}
