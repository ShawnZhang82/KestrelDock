import { spawn } from 'node:child_process';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { appendRotatingLog, createRotatingLogStream, writeLogChunkWithBackpressure } from '../core/log-manager.js';
import { interpolateEnvString } from '../core/mcp-client-pool.js';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import { EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER } from '../core/schema-validator.js';
import type { StateStore } from '../core/state-store.js';
import type {
  TaskMetrics,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
  WorkerOutputMode,
} from '../core/types.js';
import { classifyExternalWorkerFailure, type WorkerRegistry } from '../core/worker-registry.js';
import type { GenericAgentAdapter } from './generic-agent.js';
import { resolveExecutable } from './pi-worker.js';
import { sanitizeWorkerEnv } from '../platforms/generic.js';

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
      // already exited
    }
  }, graceMs);
  timer.unref();
}

export function parseExternalCliOutput(
  stdout: string,
  outputMode: WorkerOutputMode,
): { text: string; promptTokens?: number; completionTokens?: number } {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: '' };

  if (outputMode === 'claude_json') {
    try {
      const parsed = JSON.parse(trimmed) as {
        result?: unknown;
        text?: unknown;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text =
        typeof parsed.result === 'string'
          ? parsed.result
          : typeof parsed.text === 'string'
            ? parsed.text
            : trimmed;
      return {
        text,
        promptTokens:
          typeof parsed.usage?.input_tokens === 'number' ? parsed.usage.input_tokens : undefined,
        completionTokens:
          typeof parsed.usage?.output_tokens === 'number' ? parsed.usage.output_tokens : undefined,
      };
    } catch {
      return { text: trimmed };
    }
  }

  if (outputMode === 'codex_jsonl') {
    const messages: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      try {
        const ev = JSON.parse(l) as Record<string, unknown>;
        const item = ev['item'] as Record<string, unknown> | undefined;
        if (item && typeof item['text'] === 'string' && item['type'] === 'agent_message') {
          messages.push(item['text']);
        } else if (typeof ev['text'] === 'string') {
          messages.push(ev['text']);
        } else if (typeof ev['message'] === 'string') {
          messages.push(ev['message']);
        }
      } catch {
        // ignore non-JSON line
      }
    }
    return { text: messages.length > 0 ? messages[messages.length - 1]! : trimmed };
  }

  return { text: trimmed };
}

/**
 * Universal adapter for user-registered external CLI agent workers
 * (Claude Code, OpenAI Codex CLI, Kimi Code, Hermes Agent, Gemini CLI, or custom scripts).
 * Automatically falls back to built-in GenericAgentAdapter when the CLI binary is not installed
 * and `worker.fallback_to_builtin` is enabled.
 */
export class CliWorkerAdapter implements WorkerAdapter {
  public readonly name = 'cli_worker' as const;
  public readonly kind = 'model' as const;
  private readonly stateStore: StateStore;
  private readonly workerRegistry: WorkerRegistry;
  private readonly fallbackAdapter?: GenericAgentAdapter;
  private readonly gracefulKillMs: number;

  constructor(
    stateStore: StateStore,
    workerRegistry: WorkerRegistry,
    options: {
      fallbackAdapter?: GenericAgentAdapter;
      gracefulKillMs?: number;
    } = {},
  ) {
    this.stateStore = stateStore;
    this.workerRegistry = workerRegistry;
    this.fallbackAdapter = options.fallbackAdapter;
    this.gracefulKillMs = options.gracefulKillMs ?? 3000;
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const targetWorkerId = ctx.resolvedWorker?.workerId ?? ctx.role.worker_id;
    const effectiveNetworkScope =
      ctx.resolvedWorker?.effectiveNetworkPolicy === 'local_only'
        ? 'local_only'
        : ctx.request.constraints?.network_scope;
    this.workerRegistry.assertRoleWorkerAllowed(
      ctx.role,
      targetWorkerId
        ? {
            workerRef: targetWorkerId,
            networkScope: effectiveNetworkScope,
          }
        : undefined,
    );
    const worker = this.workerRegistry.getWorker(targetWorkerId!)!;

    const resolvedBin = resolveExecutable(worker.command);
    if (!resolvedBin) {
      if (worker.fallback_to_builtin && this.fallbackAdapter) {
        const fallbackBackend = ctx.backend ?? ctx.extractorBackend;
        const fallbackCapability = ctx.capability ?? ctx.extractorCapability;
        const mustStayLocal =
          ctx.role.data_policy === 'local_only' ||
          ctx.resolvedWorker?.effectiveNetworkPolicy === 'local_only' ||
          ctx.request.constraints?.network_scope === 'local_only';
        const fallbackNetworkSafe = !mustStayLocal || Boolean(fallbackBackend?.isLocal);
        if (fallbackBackend && fallbackCapability && fallbackNetworkSafe) {
          const msg = `[cli_worker:${worker.id}] Binary '${worker.command}' not found on PATH; automatically falling back to built-in generic_agent.\n`;
          await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), msg, 'utf8', {}, buildWorkerLogCallback(ctx));
          ctx.onEvent({
            type: 'worker_fallback',
            from: `cli_worker:${worker.id}`,
            to: 'generic_agent',
            reason: 'worker_binary_not_found',
            binary: worker.command,
          });
          return this.fallbackAdapter.execute(
            {
              ...ctx,
              backend: fallbackBackend,
              capability: fallbackCapability,
            },
            {
              enableWorkspaceTools: true,
              fallbackFrom: `cli_worker:${worker.id}`,
            },
          );
        }
      }
      throw new Error(
        `External CLI worker '${worker.id}' binary '${worker.command}' not found on PATH`,
      );
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });

    const outputFilePath = path.join(ctx.runDir, 'cli-output.txt');
    const usesSystemPlaceholder = worker.args.some((a) => a.includes('{system_prompt}'));
    const usesOutputFilePlaceholder = worker.args.some((a) => a.includes('{output_file}'));
    const combinedPrompt = `${frozen.systemPrompt}\n\n---\n\n${frozen.userPrompt}`;
    const promptForArg = usesSystemPlaceholder ? frozen.userPrompt : combinedPrompt;

    const expandedArgs = worker.args.map((arg) =>
      arg
        .replaceAll('{system_prompt}', frozen.systemPrompt)
        .replaceAll('{prompt}', promptForArg)
        .replaceAll('{workdir}', ctx.workspace.workdir)
        .replaceAll('{model}', ctx.capability?.model_id ?? '')
        .replaceAll('{output_file}', outputFilePath),
    );

    const customEnv: Record<string, string> = {};
    if (worker.env) {
      for (const [k, v] of Object.entries(worker.env)) {
        customEnv[k] = interpolateEnvString(v);
      }
    }

    // P25.3: Optional per-run loopback proxy routing for compatible external CLIs
    let proxySession: Awaited<ReturnType<NonNullable<WorkerExecutionContext['loopbackProxy']>['registerRunSession']>> | null = null;
    if (worker.use_node_backend_proxy && ctx.loopbackProxy && ctx.backend && ctx.capability) {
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
      // Ephemeral loopback proxy vars are injected into spawnEnv after sanitizeWorkerEnv below.
    }

    let spawnCmd = resolvedBin;
    let spawnArgs = expandedArgs;
    // Apply the same least-privilege environment policy even when OS sandboxing is disabled.
    let spawnEnv: Record<string, string> = sanitizeWorkerEnv(customEnv);

    let sandboxed = false;
    let sandboxType = `external_cli_worker:${worker.id}`;
    let sandboxCleanup: (() => Promise<void>) | undefined;

    if (worker.use_os_sandbox) {
      const wrapped = await ctx.platform.sandbox.wrapCommand(resolvedBin, expandedArgs, {
        profile: ctx.role.sandbox_profile,
        workdir: ctx.workspace.workdir,
        runDir: ctx.runDir,
        env: customEnv,
      });
      spawnCmd = wrapped.command;
      spawnArgs = wrapped.args;
      spawnEnv = wrapped.env;
      sandboxed = wrapped.sandboxed;
      sandboxType = `${wrapped.sandboxType}:${worker.id}`;
      sandboxCleanup = wrapped.cleanup;
    }

    if (proxySession) {
      // Ephemeral per-run loopback token (not a real cloud secret); bypasses isSensitiveEnvKey stripping safely.
      spawnEnv['OPENAI_BASE_URL'] = proxySession.baseUrl;
      spawnEnv['OPENAI_API_KEY'] = proxySession.apiKey;
      spawnEnv['ANTHROPIC_BASE_URL'] = proxySession.baseUrl;
      spawnEnv['ANTHROPIC_API_KEY'] = proxySession.apiKey;
    }

    let logStream: ReturnType<typeof createRotatingLogStream> | undefined;
    const MAX_CLI_OUTPUT_BUFFER_BYTES = 16 * 1024 * 1024;
    let stdoutBuf = '';
    let stdoutBytes = 0;
    let stderrBuf = '';
    let stderrBytes = 0;

    try {
      ctx.onEvent({
        type: 'cli_worker_start',
        workerId: worker.id,
        command: worker.command,
        sandboxed,
        sandboxType,
      });

      const workerLogPath = path.join(ctx.runDir, 'worker.log');
      const activeLogStream = createRotatingLogStream(workerLogPath, {}, buildWorkerLogCallback(ctx));
      logStream = activeLogStream;
      activeLogStream.write(
        `[cli_worker:${worker.id}] exec=${resolvedBin} prompt_mode=${worker.prompt_mode} output_mode=${worker.output_mode}\n`,
      );
      const exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(spawnCmd, spawnArgs, {
          cwd: ctx.workspace.workdir,
          env: spawnEnv,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        if (child.pid) {
          ctx.onPid(child.pid, child.pid);
        }

        const onAbort = () => {
          if (child.pid) {
            killProcessGroup(child.pid, this.gracefulKillMs);
          }
        };
        if (ctx.signal.aborted) {
          onAbort();
        } else {
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        if (worker.prompt_mode === 'stdin') {
          child.stdin.write(combinedPrompt, 'utf8');
        }
        child.stdin.end();

        child.stdout.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (stdoutBytes < MAX_CLI_OUTPUT_BUFFER_BYTES) {
            const remaining = MAX_CLI_OUTPUT_BUFFER_BYTES - stdoutBytes;
            stdoutBuf += chunk.length <= remaining ? text : chunk.subarray(0, remaining).toString('utf8');
            stdoutBytes += Math.min(chunk.length, remaining);
          }
          writeLogChunkWithBackpressure(activeLogStream, child.stdout, text);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (stderrBytes < MAX_CLI_OUTPUT_BUFFER_BYTES) {
            const remaining = MAX_CLI_OUTPUT_BUFFER_BYTES - stderrBytes;
            stderrBuf += chunk.length <= remaining ? text : chunk.subarray(0, remaining).toString('utf8');
            stderrBytes += Math.min(chunk.length, remaining);
          }
          writeLogChunkWithBackpressure(activeLogStream, child.stderr, `[stderr] ${text}`);
        });

        child.on('error', (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          // A spawn/child error may arrive while either pipe is paused by log
          // backpressure. Explicitly close both inputs before rejecting so the
          // helper cannot retain a paused source awaiting a drain that will not come.
          child.stdout.destroy();
          child.stderr.destroy();
          reject(err);
        });

        child.on('close', (code) => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve(code ?? 1);
        });
      });

      if (ctx.signal.aborted) {
        throw new Error(`CLI worker '${worker.id}' aborted or timed out`);
      }

      if (exitCode !== 0) {
        const classified = classifyExternalWorkerFailure(`${stderrBuf}\n${stdoutBuf}`);
        if (classified) {
          const tripped = this.workerRegistry.recordRuntimeFailure(worker.id, classified.state, classified.reason);
          ctx.onEvent({
            type: 'cli_worker_circuit_tripped',
            workerId: worker.id,
            state: tripped.state,
            reason: tripped.reason,
            expiresAt: new Date(tripped.expiresAtMs).toISOString(),
          });
        }
      }

      if (exitCode !== 0 && !stdoutBuf.trim() && !(usesOutputFilePlaceholder && fs.existsSync(outputFilePath))) {
        throw new Error(
          `CLI worker '${worker.id}' exited with code ${exitCode}: ${stderrBuf.trim().slice(0, 500) || '(no output)'}`,
        );
      }

      let rawText = '';
      let promptTokens: number | undefined;
      let completionTokens: number | undefined;

      if (usesOutputFilePlaceholder && fs.existsSync(outputFilePath)) {
        rawText = (await fsp.readFile(outputFilePath, 'utf8')).trim();
      } else {
        const parsed = parseExternalCliOutput(stdoutBuf, worker.output_mode);
        rawText = parsed.text;
        promptTokens = parsed.promptTokens;
        completionTokens = parsed.completionTokens;
      }

      const reportArtifact = await this.stateStore.writeArtifact(
        ctx.runId,
        'report.md',
        rawText.trim() || EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER,
        'text/markdown; charset=utf-8',
      );

      if (!rawText.trim()) {
        const classified = classifyExternalWorkerFailure(`${stderrBuf}\n${stdoutBuf}`);
        if (classified) {
          const tripped = this.workerRegistry.recordRuntimeFailure(worker.id, classified.state, classified.reason);
          ctx.onEvent({
            type: 'cli_worker_circuit_tripped',
            workerId: worker.id,
            state: tripped.state,
            reason: tripped.reason,
            expiresAt: new Date(tripped.expiresAtMs).toISOString(),
          });
        }
        throw new Error(
          `CLI worker '${worker.id}' produced an empty output (exit=${exitCode})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 500)}` : ''}`,
        );
      }

      if (exitCode === 0) {
        this.workerRegistry.recordRuntimeSuccess(worker.id);
      }

      const metrics: TaskMetrics = {
        runtimeMs: Date.now() - start,
        turns: 1,
        modelCalls: 1,
        promptTokens,
        completionTokens,
      };

      ctx.onEvent({
        type: 'cli_worker_end',
        workerId: worker.id,
        exitCode,
        runtimeMs: metrics.runtimeMs,
      });

      return {
        rawText,
        artifacts: [reportArtifact],
        metrics,
        sandboxed,
        sandboxType,
      };
    } finally {
      if (proxySession) {
        proxySession.release();
      }
      if (logStream) await logStream.endAndWait();
      if (sandboxCleanup) {
        await sandboxCleanup();
      }
    }
  }
}
