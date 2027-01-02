import { spawn } from 'node:child_process';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { appendRotatingLog, createRotatingLogStream, writeLogChunkWithBackpressure } from '../core/log-manager.js';
import { interpolateEnvString } from '../core/mcp-client-pool.js';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import { extractAcpSessionUpdateText, extractAcpToolProgress } from '../core/acp-utils.js';
import { EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER } from '../core/schema-validator.js';
import { redactSensitiveText } from '../core/secret-hygiene.js';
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
    if (!targetWorkerId) {
      throw new Error(
        `Role '${ctx.role.id}' invoked cli_worker without a resolved external worker ID.`,
      );
    }
    const worker = this.workerRegistry.getWorker(targetWorkerId);
    if (!worker) {
      throw new Error(
        `External CLI worker '${targetWorkerId}' is not registered in workers.yaml.`,
      );
    }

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

    // P25.3: Circuit-open fast path — fail fast without spawning a CLI known to be in
    // auth_failed / quota_exceeded cooldown; let Dispatcher's fallback_on_error + idempotent gate decide fallback.
    const openCircuit = this.workerRegistry.getCircuitState(worker.id);
    if (openCircuit) {
      throw new Error(
        `External CLI worker '${worker.id}' circuit open (${openCircuit.state}) until ${new Date(openCircuit.expiresAtMs).toISOString()}: ${openCircuit.reason}`,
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
    let spawnArgs =
      worker.protocol === 'acp'
        ? (worker.auth_check?.acp_args && worker.auth_check.acp_args.length > 0 ? [...worker.auth_check.acp_args] : ['acp'])
        : expandedArgs;
    // Apply the same least-privilege environment policy even when OS sandboxing is disabled.
    let spawnEnv: Record<string, string> = sanitizeWorkerEnv(customEnv);

    let sandboxed = false;
    let sandboxType = worker.protocol === 'acp'
      ? `external_acp_worker:${worker.id}`
      : `external_cli_worker:${worker.id}`;
    let sandboxCleanup: (() => Promise<void>) | undefined;

    if (worker.use_os_sandbox) {
      const wrapped = await ctx.platform.sandbox.wrapCommand(resolvedBin, spawnArgs, {
        profile: ctx.role.sandbox_profile,
        workdir: ctx.workspace.workdir,
        runDir: ctx.runDir,
        env: customEnv,
        ...(proxySession ? { allowLoopbackPort: proxySession.port } : {}),
      });
      spawnCmd = wrapped.command;
      spawnArgs = wrapped.args;
      spawnEnv = wrapped.env;
      sandboxed = wrapped.sandboxed;
      sandboxType = worker.protocol === 'acp'
        ? `${wrapped.sandboxType}:${worker.id}:acp`
        : `${wrapped.sandboxType}:${worker.id}`;
      sandboxCleanup = wrapped.cleanup;
    }

    if (proxySession) {
      // Ephemeral per-run loopback token (not a real cloud secret); bypasses isSensitiveEnvKey stripping safely.
      spawnEnv['OPENAI_BASE_URL'] = proxySession.baseUrl;
      spawnEnv['OPENAI_API_KEY'] = proxySession.apiKey;
      spawnEnv['ANTHROPIC_BASE_URL'] = proxySession.baseUrl;
      spawnEnv['ANTHROPIC_API_KEY'] = proxySession.apiKey;
    }

    if (worker.protocol === 'acp') {
      return this.executeAcp({
        ctx,
        worker,
        resolvedBin,
        spawnCmd,
        spawnArgs,
        spawnEnv,
        combinedPrompt,
        sandboxed,
        sandboxType,
        start,
        proxySession,
        sandboxCleanup,
      });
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
          `CLI worker '${worker.id}' exited with code ${exitCode}: ${redactSensitiveText(stderrBuf.trim()).slice(0, 500) || '(no output)'}`,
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
          `CLI worker '${worker.id}' produced an empty output (exit=${exitCode})${stderrBuf.trim() ? `: ${redactSensitiveText(stderrBuf.trim()).slice(0, 500)}` : ''}`,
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

  /**
   * P25.6: Unified ACP (Agent Client Protocol) execution over persistent stdio JSON-RPC:
   * initialize -> session/new -> optional session/set_mode (read-only='plan', write='auto')
   * -> session/prompt -> session/update streaming -> session/cancel on abort.
   */
  private async executeAcp(params: {
    ctx: WorkerExecutionContext;
    worker: NonNullable<ReturnType<WorkerRegistry['getWorker']>>;
    resolvedBin: string;
    spawnCmd: string;
    spawnArgs: string[];
    spawnEnv: Record<string, string>;
    combinedPrompt: string;
    sandboxed: boolean;
    sandboxType: string;
    start: number;
    proxySession: Awaited<ReturnType<NonNullable<WorkerExecutionContext['loopbackProxy']>['registerRunSession']>> | null;
    sandboxCleanup?: () => Promise<void>;
  }): Promise<WorkerExecutionOutput> {
    const {
      ctx,
      worker,
      resolvedBin,
      spawnCmd,
      spawnArgs,
      spawnEnv,
      combinedPrompt,
      sandboxed,
      sandboxType,
      start,
      proxySession,
      sandboxCleanup,
    } = params;

    const acpMode: 'plan' | 'auto' =
      ctx.role.write_access === 'none' || ctx.role.permission_tier === 'read' ? 'plan' : 'auto';
    let logStream: ReturnType<typeof createRotatingLogStream> | undefined;
    const MAX_ACP_TEXT_BYTES = 16 * 1024 * 1024;
    let streamedText = '';
    let streamedBytes = 0;
    let stderrBuf = '';

    try {
      ctx.onEvent({
        type: 'cli_worker_start',
        workerId: worker.id,
        command: worker.command,
        protocol: 'acp',
        acpMode,
        sandboxed,
        sandboxType,
      });

      const workerLogPath = path.join(ctx.runDir, 'worker.log');
      const activeLogStream = createRotatingLogStream(workerLogPath, {}, buildWorkerLogCallback(ctx));
      logStream = activeLogStream;
      activeLogStream.write(
        `[cli_worker:${worker.id}] protocol=acp mode=${acpMode} exec=${resolvedBin}\n`,
      );

      const acpOutcome = await new Promise<{
        ok: boolean;
        text: string;
        promptTokens?: number;
        completionTokens?: number;
        error?: string;
        cancelled?: boolean;
      }>((resolve) => {
        let settled = false;
        let lineBuf = '';
        let sessionId = '';
        let promptRequestId = 3;
        let cancelSent = false;
        let lastThoughtEventAt = 0;
        const toolInfoByCallId = new Map<string, { title: string; kind?: string }>();

        const child = spawn(spawnCmd, spawnArgs, {
          cwd: ctx.workspace.workdir,
          env: spawnEnv,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        if (child.pid) {
          ctx.onPid(child.pid, child.pid);
        }

        const sendRpc = (payload: Record<string, unknown>) => {
          try {
            child.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
          } catch {
            // stdin closed
          }
        };

        const finish = (outcome: {
          ok: boolean;
          text: string;
          promptTokens?: number;
          completionTokens?: number;
          error?: string;
          cancelled?: boolean;
        }) => {
          if (settled) return;
          settled = true;
          ctx.signal.removeEventListener('abort', onAbort);
          try { child.stdin.end(); } catch {}
          if (child.pid) {
            killProcessGroup(child.pid, Math.min(this.gracefulKillMs, 1000));
          }
          resolve(outcome);
        };

        const onAbort = () => {
          if (sessionId && !cancelSent) {
            cancelSent = true;
            sendRpc({
              jsonrpc: '2.0',
              method: 'session/cancel',
              params: { sessionId },
            });
            ctx.onEvent({
              type: 'cli_worker_acp_cancel',
              workerId: worker.id,
              sessionId,
            });
          }
          const killTimer = setTimeout(() => {
            if (child.pid) {
              killProcessGroup(child.pid, this.gracefulKillMs);
            }
            finish({ ok: false, text: streamedText, cancelled: true, error: `ACP worker '${worker.id}' aborted or timed out` });
          }, Math.min(500, this.gracefulKillMs));
          killTimer.unref?.();
        };

        if (ctx.signal.aborted) {
          onAbort();
        } else {
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        const sendPrompt = () => {
          sendRpc({
            jsonrpc: '2.0',
            id: promptRequestId,
            method: 'session/prompt',
            params: {
              sessionId,
              prompt: [{ type: 'text', text: combinedPrompt }],
            },
          });
        };

        child.stdout.on('data', (chunk: Buffer) => {
          lineBuf += chunk.toString('utf8');
          let nl: number;
          while ((nl = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, nl).trim();
            lineBuf = lineBuf.slice(nl + 1);
            if (!line.startsWith('{')) continue;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (typeof msg['method'] === 'string' && msg['id'] !== undefined) {
              // Incoming agent->client JSON-RPC request: always respond so ACP never deadlocks waiting for client.
              const method = msg['method'];
              if (method === 'session/request_permission') {
                const params = (msg['params'] && typeof msg['params'] === 'object' ? msg['params'] : {}) as Record<string, unknown>;
                const rawOpts = Array.isArray(params['options']) ? (params['options'] as Array<Record<string, unknown>>) : [];
                const norm = (o: Record<string, unknown>) => ({
                  optionId: typeof o['optionId'] === 'string' ? o['optionId'] : (typeof o['id'] === 'string' ? o['id'] : ''),
                  kind: typeof o['kind'] === 'string' ? o['kind'] : '',
                  name: typeof o['name'] === 'string' ? o['name'] : '',
                });
                const options = rawOpts.map(norm).filter((o) => o.optionId);
                const chosen =
                  acpMode === 'plan'
                    ? (options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ?? null)
                    : (options.find((o) => o.kind === 'allow_once') ?? null);
                const toolCall = params['toolCall'] && typeof params['toolCall'] === 'object'
                  ? (params['toolCall'] as Record<string, unknown>)
                  : null;
                ctx.onEvent({
                  type: 'cli_worker_acp_permission',
                  workerId: worker.id,
                  sessionId,
                  acpMode,
                  decision: chosen ? (acpMode === 'plan' ? 'rejected_readonly_policy' : 'allowed_once') : 'cancelled_no_safe_option',
                  ...(chosen?.name ? { chosenOptionName: chosen.name.slice(0, 120) } : {}),
                  ...(typeof toolCall?.['title'] === 'string' && toolCall['title'] ? { toolTitle: toolCall['title'].slice(0, 200) } : {}),
                  ...(typeof toolCall?.['kind'] === 'string' && toolCall['kind'] ? { toolKind: toolCall['kind'].slice(0, 60) } : {}),
                });
                sendRpc({
                  jsonrpc: '2.0',
                  id: msg['id'],
                  result: {
                    outcome: chosen
                      ? { outcome: 'selected', optionId: chosen.optionId }
                      : { outcome: 'cancelled' },
                  },
                });
              } else {
                sendRpc({
                  jsonrpc: '2.0',
                  id: msg['id'],
                  error: { code: -32601, message: `Unsupported ACP client method: ${method}` },
                });
              }
              continue;
            }

            if (msg['method'] === 'session/update' && msg['params'] && typeof msg['params'] === 'object') {
              const upd = (msg['params'] as Record<string, unknown>)['update'];
              if (upd && typeof upd === 'object' && !Array.isArray(upd)) {
                const tp = extractAcpToolProgress(upd as Record<string, unknown>);
                if (tp) {
                  if (tp.toolCallId && (tp.title || tp.kind)) {
                    const prev = toolInfoByCallId.get(tp.toolCallId);
                    toolInfoByCallId.set(tp.toolCallId, {
                      title: tp.title ?? prev?.title ?? '',
                      ...(tp.kind ?? prev?.kind ? { kind: (tp.kind ?? prev?.kind)! } : {}),
                    });
                  }
                  const known = tp.toolCallId ? toolInfoByCallId.get(tp.toolCallId) : undefined;
                  const resolvedTitle = (tp.title ?? known?.title ?? (known?.kind ? `${known.kind} 工具` : '工具调用')).slice(0, 160);
                  const resolvedKind = tp.kind ?? known?.kind;
                  ctx.onEvent({
                    type: 'cli_worker_acp_tool',
                    workerId: worker.id,
                    sessionId,
                    ...(tp.toolCallId ? { toolCallId: tp.toolCallId } : {}),
                    tool: resolvedTitle,
                    title: resolvedTitle,
                    ...(resolvedKind ? { kind: resolvedKind } : {}),
                    ...(tp.status ? { status: tp.status } : {}),
                  });
                }
                if ((upd as Record<string, unknown>)['sessionUpdate'] === 'agent_thought_chunk') {
                  const nowMs = Date.now();
                  if (nowMs - lastThoughtEventAt >= 5000) {
                    lastThoughtEventAt = nowMs;
                    ctx.onEvent({ type: 'cli_worker_acp_thinking', workerId: worker.id, sessionId });
                  }
                }
                const piece = extractAcpSessionUpdateText(upd as Record<string, unknown>);
                if (piece) {
                  const pieceBytes = Buffer.byteLength(piece, 'utf8');
                  if (streamedBytes < MAX_ACP_TEXT_BYTES) {
                    streamedText += piece;
                    streamedBytes += pieceBytes;
                  }
                  ctx.onTextDelta?.(piece);
                  writeLogChunkWithBackpressure(activeLogStream, child.stdout, redactSensitiveText(piece));
                  ctx.onEvent({
                    type: 'cli_worker_acp_update',
                    workerId: worker.id,
                    sessionId,
                    chars: piece.length,
                  });
                }
              }
              continue;
            }

            if (!msg['method'] && msg['id'] === 1) {
              if (msg['error'] && typeof msg['error'] === 'object') {
                const errObj = msg['error'] as Record<string, unknown>;
                finish({
                  ok: false,
                  text: '',
                  error: `ACP initialize error (${String(errObj['code'] ?? 'unknown')}): ${String(errObj['message'] ?? 'failed')}`,
                });
                return;
              }
              sendRpc({
                jsonrpc: '2.0',
                id: 2,
                method: 'session/new',
                params: {
                  cwd: ctx.workspace.workdir,
                  mcpServers: [],
                  mode: acpMode,
                },
              });
            } else if (!msg['method'] && msg['id'] === 2) {
              if (msg['error'] && typeof msg['error'] === 'object') {
                const errObj = msg['error'] as Record<string, unknown>;
                finish({
                  ok: false,
                  text: '',
                  error: `ACP session/new error (${String(errObj['code'] ?? 'unknown')}): ${String(errObj['message'] ?? 'failed')}`,
                });
                return;
              }
              const res = (msg['result'] && typeof msg['result'] === 'object' ? msg['result'] : {}) as Record<string, unknown>;
              sessionId = typeof res['sessionId'] === 'string' && res['sessionId'].trim() ? res['sessionId'] : 'sess_1';
              const modes = res['modes'] as Record<string, unknown> | undefined;
              const currentMode = typeof modes?.['currentModeId'] === 'string' ? modes['currentModeId'] : undefined;
              const availableModes = Array.isArray(modes?.['availableModes'])
                ? (modes['availableModes'] as Array<Record<string, unknown>>)
                    .map((m) => (typeof m?.['id'] === 'string' ? m['id'] : null))
                    .filter((v): v is string => v !== null)
                : [];
              if (availableModes.includes(acpMode) && currentMode !== acpMode) {
                promptRequestId = 4;
                sendRpc({
                  jsonrpc: '2.0',
                  id: 3,
                  method: 'session/set_mode',
                  params: { sessionId, modeId: acpMode },
                });
              } else {
                promptRequestId = 3;
                sendPrompt();
              }
            } else if (!msg['method'] && promptRequestId === 4 && msg['id'] === 3) {
              // Non-fatal if server rejects session/set_mode; continue to session/prompt
              sendPrompt();
            } else if (!msg['method'] && msg['id'] === promptRequestId) {
              if (msg['error'] && typeof msg['error'] === 'object') {
                const errObj = msg['error'] as Record<string, unknown>;
                finish({
                  ok: false,
                  text: streamedText,
                  error: `ACP session/prompt error (${String(errObj['code'] ?? 'unknown')}): ${String(errObj['message'] ?? 'failed')}`,
                });
                return;
              }
              const res = (msg['result'] && typeof msg['result'] === 'object' ? msg['result'] : {}) as Record<string, unknown>;
              const usage = (res['usage'] && typeof res['usage'] === 'object' ? res['usage'] : undefined) as Record<string, unknown> | undefined;
              const fallbackText =
                typeof res['text'] === 'string'
                  ? res['text']
                  : typeof res['output'] === 'string'
                    ? res['output']
                    : typeof res['result'] === 'string'
                      ? res['result']
                      : '';
              finish({
                ok: true,
                text: (streamedText || fallbackText).trim(),
                promptTokens:
                  typeof usage?.['inputTokens'] === 'number'
                    ? usage['inputTokens']
                    : typeof usage?.['input_tokens'] === 'number'
                      ? usage['input_tokens']
                      : undefined,
                completionTokens:
                  typeof usage?.['outputTokens'] === 'number'
                    ? usage['outputTokens']
                    : typeof usage?.['output_tokens'] === 'number'
                      ? usage['output_tokens']
                      : undefined,
              });
              return;
            }
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (stderrBuf.length < 256 * 1024) stderrBuf += text;
          writeLogChunkWithBackpressure(activeLogStream, child.stderr, `[stderr] ${redactSensitiveText(text)}`);
        });

        child.on('error', (err) => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ ok: false, text: streamedText, error: err.message });
        });

        child.on('close', (code) => {
          finish({
            ok: false,
            text: streamedText,
            error: `ACP worker '${worker.id}' exited prematurely (code ${code ?? 'null'})${stderrBuf.trim() ? `: ${redactSensitiveText(stderrBuf.trim()).slice(0, 300)}` : ''}`,
          });
        });

        sendRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        });
      });

      if (ctx.signal.aborted || acpOutcome.cancelled) {
        throw new Error(`ACP worker '${worker.id}' aborted or timed out`);
      }

      if (!acpOutcome.ok || !acpOutcome.text.trim()) {
        const combinedErr = `${acpOutcome.error ?? ''}\n${stderrBuf}`;
        const classified = classifyExternalWorkerFailure(combinedErr);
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
          redactSensitiveText(acpOutcome.error || `ACP worker '${worker.id}' produced empty output`).slice(0, 500),
        );
      }

      const rawText = acpOutcome.text;
      const reportArtifact = await this.stateStore.writeArtifact(
        ctx.runId,
        'report.md',
        rawText.trim() || EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER,
        'text/markdown; charset=utf-8',
      );

      this.workerRegistry.recordRuntimeSuccess(worker.id);
      const metrics: TaskMetrics = {
        runtimeMs: Date.now() - start,
        turns: 1,
        modelCalls: 1,
        promptTokens: acpOutcome.promptTokens,
        completionTokens: acpOutcome.completionTokens,
      };
      ctx.onEvent({
        type: 'cli_worker_end',
        workerId: worker.id,
        protocol: 'acp',
        acpMode,
        exitCode: 0,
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
