import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import type { StateStore } from '../core/state-store.js';
import type {
  ReasoningMode,
  TaskMetrics,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';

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

  constructor(
    stateStore: StateStore,
    options: { piBinary?: string; gracefulKillMs?: number } = {},
  ) {
    this.stateStore = stateStore;
    this.piBinary = options.piBinary ?? process.env['KESTRELDOCK_PI_BIN'] ?? 'pi';
    this.gracefulKillMs = options.gracefulKillMs ?? 3000;
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    if (!ctx.backend || !ctx.capability) {
      throw new Error(
        `PiWorkerAdapter requires a resolved InferenceBackend and CapabilityBinding for role '${ctx.role.name}'`,
      );
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });

    // Write isolated ephemeral pi agent config pointing strictly to the resolved backend
    const agentDir = path.join(ctx.runDir, 'pi-agent');
    await fsp.mkdir(agentDir, { recursive: true });
    const modelsJson = {
      providers: {
        kestreldock: {
          baseUrl: ctx.backend.baseUrl,
          api: 'openai-completions',
          apiKey: ctx.backend.apiKey || 'kestreldock-local',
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
    await fsp.writeFile(
      path.join(agentDir, 'models.json'),
      JSON.stringify(modelsJson, null, 2),
      'utf8',
    );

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

    const wrapped = await ctx.platform.sandbox.wrapCommand(this.piBinary, piArgs, {
      profile: ctx.role.sandbox_profile,
      workdir: ctx.workspace.workdir,
      runDir: ctx.runDir,
      env: {
        PI_OFFLINE: '1',
        PI_CODING_AGENT_DIR: agentDir,
      },
    });

    const workerLogPath = path.join(ctx.runDir, 'worker.log');
    const logStream = fs.createWriteStream(workerLogPath, { flags: 'a' });

    let turns = 0;
    let toolCalls = 0;
    let modelCalls = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    let finalAssistantText = '';
    let maxTurnsExceeded = false;
    const stderrChunks: string[] = [];

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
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
        rl.on('line', (line) => {
          logStream.write(`${line}\n`);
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
              ctx.onEvent({ type: 'pi_tool_call', tool: ev.toolName ?? 'unknown' });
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
          logStream.write(`[stderr] ${text}`);
        });

        child.on('error', (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          rl.close();
          logStream.end();
          reject(err);
        });

        child.on('close', (code, signal) => {
          ctx.signal.removeEventListener('abort', onAbort);
          rl.close();
          logStream.end();
          resolve({ code, signal });
        });
      },
    );

    if (ctx.signal.aborted) {
      throw new Error('Worker execution aborted');
    }

    if (exitResult.code !== 0 && !finalAssistantText) {
      const stderrSummary = stderrChunks.join('').trim().slice(0, 500);
      throw new Error(
        `pi worker exited with code ${exitResult.code ?? 'null'} (signal ${exitResult.signal ?? 'none'})${maxTurnsExceeded ? ' [max_turns_exceeded]' : ''}: ${stderrSummary}`,
      );
    }

    const reportArtifact = await this.stateStore.writeArtifact(
      ctx.runId,
      'report.md',
      finalAssistantText || '(empty assistant response)',
      'text/markdown; charset=utf-8',
    );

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
  }
}
