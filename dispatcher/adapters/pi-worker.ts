import { spawn } from 'node:child_process';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { appendRotatingLog, createRotatingLogStream, writeLogChunkWithBackpressure } from '../core/log-manager.js';
import { withSandboxCleanup } from '../platforms/sandbox-cleanup.js';
import readline from 'node:readline';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import { redactSensitiveText } from '../core/secret-hygiene.js';
import type { StateStore } from '../core/state-store.js';
import type { GenericAgentAdapter } from './generic-agent.js';
import { PiMcpBridgeSession } from './pi-mcp-bridge.js';
import {
  LINUX_INFERENCE_BRIDGE_MOUNT_PATH,
  LINUX_MCP_BRIDGE_MOUNT_PATH,
} from '../platforms/linux.js';
import {
  assertLoopbackInferenceUpstream,
  startLinuxInferenceBroker,
  type LinuxInferenceBrokerHandle,
} from '../platforms/linux-inference-broker.js';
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

export interface PiJsonEvent {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  result?:
    | string
    | {
        content?: PiMessageContentBlock[];
        structuredContent?: unknown;
      };
  isError?: boolean;
  message?: {
    role?: string;
    toolCallId?: string;
    toolName?: string;
    stopReason?: string;
    content?: PiMessageContentBlock[];
    isError?: boolean;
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

export const PI_MAX_TOOL_RESULT_ENTRIES = 12;
export const PI_MAX_SINGLE_TOOL_RESULT_CHARS = 1200;
export const PI_MAX_TOTAL_TOOL_RESULT_CHARS = 8000;
export const PI_DEFAULT_MAX_CONSECUTIVE_DUPLICATE_TOOLS = 3;
export const PI_DEFAULT_MAX_CONSECUTIVE_SAME_TARGET_INSPECTIONS = 4;

const INSPECTION_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

function canonicalizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== 'object') return '{}';
  const sortedKeys = Object.keys(args).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    normalized[k] = args[k];
  }
  try {
    return JSON.stringify(normalized);
  } catch {
    return '{}';
  }
}

function compactArgsPreview(args: Record<string, unknown> | undefined, maxChars = 160): string {
  const raw = canonicalizeArgs(args);
  if (raw === '{}') return '';
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw;
}

export function extractPiToolResultText(ev: PiJsonEvent): string {
  let raw = '';
  if (ev.type === 'tool_execution_end') {
    if (typeof ev.result === 'string') {
      raw = ev.result;
    } else if (ev.result && typeof ev.result === 'object') {
      if (Array.isArray(ev.result.content)) {
        raw = ev.result.content
          .filter((c) => c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text as string)
          .join('\n');
      }
      if (!raw && ev.result.structuredContent !== undefined) {
        raw = typeof ev.result.structuredContent === 'string'
          ? ev.result.structuredContent
          : JSON.stringify(ev.result.structuredContent);
      }
    }
  } else if (ev.type === 'message_end' && ev.message?.role === 'toolResult') {
    if (Array.isArray(ev.message.content)) {
      raw = ev.message.content
        .filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text as string)
        .join('\n');
    }
  }
  return redactSensitiveText(raw).trim();
}

export class PiToolResultCollector {
  private readonly entries: string[] = [];
  private readonly seenCallIds = new Set<string>();
  private totalChars = 0;

  constructor(
    private readonly limits: {
      maxEntries?: number;
      maxSingleChars?: number;
      maxTotalChars?: number;
    } = {},
  ) {}

  public record(input: {
    turn: number;
    toolCallId?: string;
    toolName: string;
    args?: Record<string, unknown>;
    text: string;
    isError?: boolean;
  }): boolean {
    if (input.toolCallId) {
      if (this.seenCallIds.has(input.toolCallId)) return false;
      this.seenCallIds.add(input.toolCallId);
    }
    const maxEntries = this.limits.maxEntries ?? PI_MAX_TOOL_RESULT_ENTRIES;
    const maxSingleChars = this.limits.maxSingleChars ?? PI_MAX_SINGLE_TOOL_RESULT_CHARS;
    const maxTotalChars = this.limits.maxTotalChars ?? PI_MAX_TOTAL_TOOL_RESULT_CHARS;

    if (this.entries.length >= maxEntries || this.totalChars >= maxTotalChars) {
      return false;
    }
    const cleaned = input.text.trim();
    if (!cleaned) return false;

    const remainingTotal = maxTotalChars - this.totalChars;
    const allowedBody = Math.min(maxSingleChars, Math.max(0, remainingTotal));
    if (allowedBody <= 0) return false;

    const truncatedBody = cleaned.length > allowedBody
      ? `${cleaned.slice(0, allowedBody)}… [truncated]`
      : cleaned;
    const argPreview = compactArgsPreview(input.args);
    const header = `[turn ${input.turn}] ${input.toolName}${argPreview ? `(${argPreview})` : ''}${input.isError ? ' [error]' : ''}:`;
    const entry = `${header}\n${truncatedBody}`;

    this.entries.push(entry);
    this.totalChars += entry.length;
    return true;
  }

  public getEntries(): string[] {
    return [...this.entries];
  }

  public getTotalChars(): number {
    return this.totalChars;
  }
}

export interface PiToolLoopCheckResult {
  tripped: boolean;
  reason?: 'exact_duplicate_tool_loop' | 'same_target_inspection_loop';
  signature: string;
  count: number;
}

export class PiToolLoopDetector {
  private lastExactSignature = '';
  private exactStreak = 0;
  private lastInspectionTarget = '';
  private inspectionTargetStreak = 0;
  private readonly maxExactConsecutive: number;
  private readonly maxSameTargetInspections: number;

  constructor(options: {
    maxExactConsecutive?: number;
    maxSameTargetInspections?: number;
  } = {}) {
    this.maxExactConsecutive = Math.max(2, options.maxExactConsecutive ?? PI_DEFAULT_MAX_CONSECUTIVE_DUPLICATE_TOOLS);
    this.maxSameTargetInspections = Math.max(
      2,
      options.maxSameTargetInspections ?? PI_DEFAULT_MAX_CONSECUTIVE_SAME_TARGET_INSPECTIONS,
    );
  }

  public recordAssistantText(): void {
    this.lastExactSignature = '';
    this.exactStreak = 0;
    this.lastInspectionTarget = '';
    this.inspectionTargetStreak = 0;
  }

  public recordToolCall(toolName: string, args?: Record<string, unknown>): PiToolLoopCheckResult {
    const exactSig = `${toolName}:${canonicalizeArgs(args)}`;
    if (exactSig === this.lastExactSignature) {
      this.exactStreak += 1;
    } else {
      this.lastExactSignature = exactSig;
      this.exactStreak = 1;
    }
    if (this.exactStreak >= this.maxExactConsecutive) {
      return {
        tripped: true,
        reason: 'exact_duplicate_tool_loop',
        signature: exactSig,
        count: this.exactStreak,
      };
    }

    const rawPath = args && typeof args['path'] === 'string' ? args['path'].trim() : '';
    if (INSPECTION_TOOLS.has(toolName) && rawPath) {
      if (rawPath === this.lastInspectionTarget) {
        this.inspectionTargetStreak += 1;
      } else {
        this.lastInspectionTarget = rawPath;
        this.inspectionTargetStreak = 1;
      }
      if (this.inspectionTargetStreak >= this.maxSameTargetInspections) {
        return {
          tripped: true,
          reason: 'same_target_inspection_loop',
          signature: `inspect:${rawPath}`,
          count: this.inspectionTargetStreak,
        };
      }
    } else {
      this.lastInspectionTarget = '';
      this.inspectionTargetStreak = 0;
    }

    return { tripped: false, signature: exactSig, count: this.exactStreak };
  }
}

export function buildPiSynthesisTraceSummary(input: {
  task: string;
  workdir: string;
  toolCalls: number;
  observedTools: readonly string[];
  toolResults: readonly string[];
  collectedSnippets: readonly string[];
  prePipelineSummaryText?: string;
}): string {
  return [
    `Original Task: ${input.task}`,
    `Workspace: ${input.workdir}`,
    input.observedTools.length > 0
      ? `Tool calls executed (${input.toolCalls} total):\n- ${input.observedTools.join('\n- ')}`
      : '',
    input.toolResults.length > 0
      ? `Observed tool results (bounded):\n${input.toolResults.join('\n---\n')}`
      : '',
    input.collectedSnippets.length > 0
      ? `Intermediate assistant notes:\n${input.collectedSnippets.join('\n---\n')}`
      : '',
    input.prePipelineSummaryText
      ? `Pre-pipeline context:\n${input.prePipelineSummaryText.slice(0, 4000)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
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

    const runFallback = async (
      reason: string,
      extraEvent: Record<string, unknown> = {},
      logLine?: string,
    ): Promise<WorkerExecutionOutput> => {
      if (!this.fallbackAdapter) {
        throw new Error(`pi_worker unavailable (${reason}) and no fallback adapter is configured`);
      }
      if (logLine) {
        await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), logLine, 'utf8', {}, buildWorkerLogCallback(ctx));
      }
      ctx.onEvent({
        type: 'worker_fallback',
        from: 'pi_worker',
        to: 'generic_agent',
        reason,
        ...extraEvent,
      });
      const out = await this.fallbackAdapter.execute(ctx, {
        enableWorkspaceTools: true,
        fallbackFrom: reason,
      });
      out.metrics = {
        ...(out.metrics ?? {}),
        effectiveAdapter: 'generic_agent',
        fallbackFrom: 'pi_worker',
        fallbackReason: reason,
      };
      return out;
    };

    // Primary path: prefer `pi` CLI inside OS sandbox; if missing, auto-fallback to built-in generic_agent
    const resolvedPi = resolveExecutable(this.piBinary);
    if (!resolvedPi) {
      if (this.fallbackAdapter) {
        return runFallback(
          'pi_binary_not_found',
          { binary: this.piBinary },
          `[pi_worker] External worker binary '${this.piBinary}' not found on PATH; automatically falling back to built-in generic_agent with workspace-scoped tools.\n`,
        );
      }
      throw new Error(
        `External worker binary '${this.piBinary}' not found on PATH and no fallback adapter is configured`,
      );
    }

    if (ctx.delegation && this.fallbackAdapter) {
      return runFallback(
        'delegation_requires_generic_loop',
        {},
        `[pi_worker] Agent run enables subagent delegation; delegating to generic_agent so delegate_subtask runs inside the tool loop.\n`,
      );
    }

    const hasMcpTools = Boolean(ctx.role.mcp_tools && ctx.role.mcp_tools.length > 0);
    let bridgeToolsResolved: Awaited<ReturnType<NonNullable<WorkerExecutionContext['mcpPool']>['resolveToolsForRole']>> | null = null;
    let bridgeSetupError: string | null = null;
    if (hasMcpTools) {
      if (!ctx.mcpPool) {
        if (this.fallbackAdapter) {
          return runFallback(
            'mcp_pool_unavailable',
            {},
            `[pi_worker] Role '${ctx.role.id}' binds MCP tools but host mcpPool is unavailable; delegating to generic_agent.\n`,
          );
        }
        throw new Error(`Role '${ctx.role.id}' requires MCP tools but host mcpPool is unavailable`);
      }
      try {
        bridgeToolsResolved = await ctx.mcpPool.resolveToolsForRole(ctx.role, ctx.signal);
      } catch (err) {
        bridgeSetupError = err instanceof Error ? err.message : String(err);
        if (this.fallbackAdapter) {
          return runFallback(
            'mcp_bridge_setup_failed',
            { error: bridgeSetupError },
            `[pi_worker] Failed to resolve MCP tools for bridge: ${bridgeSetupError}; falling back to generic_agent.\n`,
          );
        }
        throw new Error(`pi_worker MCP bridge setup failed: ${bridgeSetupError}`);
      }
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });
    const piUserPrompt = ctx.assembledContextText
      ? `${frozen.userPrompt}\n\n${ctx.assembledContextText}`
      : frozen.userPrompt;

    // Write isolated ephemeral pi agent config pointing strictly to the resolved backend.
    // When loopbackProxy is attached, route through 127.0.0.1:<ephemeralPort> with a per-run
    // random token so real cloud API keys never touch disk, no_net OS sandboxing stays intact,
    // and mid-run 429/5xx key/model failover happens transparently without restarting `pi`.
    const agentDir = path.join(ctx.runDir, 'pi-agent');
    await fsp.mkdir(agentDir, { recursive: true });
    let proxySession: Awaited<ReturnType<NonNullable<WorkerExecutionContext['loopbackProxy']>['registerRunSession']>> | null = null;
    let bridgeSession: PiMcpBridgeSession | null = null;
    let bridgeExtPath: string | null = null;
    let linuxInferenceBroker: LinuxInferenceBrokerHandle | null = null;
    const useLinuxBwrapUds =
      process.platform === 'linux' && ctx.platform.sandbox.name === 'linux_bwrap';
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

    // P51.4: On Linux bwrap worktree_rw_no_net, bridge loopback inference through a host AF_UNIX broker +
    // in-namespace 127.0.0.1 shim so `pi` keeps full `--unshare-net` isolation (no host network or host loopback exposure).
    let netnsShimPath: string | null = null;
    if (useLinuxBwrapUds && ctx.role.sandbox_profile === 'worktree_rw_no_net') {
      try {
        assertLoopbackInferenceUpstream(effectiveBaseUrl);
        linuxInferenceBroker = await startLinuxInferenceBroker({
          upstreamBaseUrl: effectiveBaseUrl,
          upstreamApiKey: effectiveApiKey,
          upstreamTimeoutMs: Math.max(30_000, Math.min(ctx.timeoutMs, 300_000)),
        });
      } catch {
        linuxInferenceBroker = null;
      }
    }

    const modelsJson = {
      providers: {
        kestreldock: {
          baseUrl: effectiveBaseUrl,
          api: 'openai-completions',
          apiKey: linuxInferenceBroker ? linuxInferenceBroker.token : effectiveApiKey,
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

    if (linuxInferenceBroker) {
      netnsShimPath = path.join(agentDir, 'kdk-netns-shim.mjs');
      const shimSource = `// Auto-generated per-run isolated-netns inference loopback->UDS shim.
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';

const [modelsPath, socketPath, targetBin, ...targetArgs] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  const upReq = http.request({
    socketPath,
    path: req.url || '/',
    method: req.method || 'GET',
    headers: req.headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode ?? 502, upRes.headers);
    upRes.pipe(res);
  });
  upReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'netns inference bridge error: ' + err.message } }));
    } else {
      res.end();
    }
  });
  req.pipe(upReq);
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  try {
    const cfg = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    cfg.providers.kestreldock.baseUrl = 'http://127.0.0.1:' + port + '/v1';
    fs.writeFileSync(modelsPath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    process.stderr.write('[kdk-netns-shim] failed to update models.json: ' + (err?.message || String(err)) + '\\n');
    server.close();
    process.exit(1);
    return;
  }
  const child = spawn(targetBin, targetArgs, { stdio: 'inherit', env: process.env });
  const forward = (sig) => { try { child.kill(sig); } catch {} };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));
  child.on('exit', (code, signal) => {
    server.close(() => {
      if (signal) {
        try { process.kill(process.pid, signal); } catch { process.exit(1); }
      } else {
        process.exit(code ?? 1);
      }
    });
  });
  child.on('error', (err) => {
    process.stderr.write('[kdk-netns-shim] spawn failed: ' + (err?.message || String(err)) + '\\n');
    server.close(() => process.exit(1));
  });
});
`;
      await fsp.writeFile(netnsShimPath, shimSource, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') await fsp.chmod(netnsShimPath, 0o600);
    }

    if (bridgeToolsResolved && bridgeToolsResolved.length > 0 && ctx.mcpPool) {
      try {
        bridgeSession = await PiMcpBridgeSession.create({
          mcpPool: ctx.mcpPool,
          role: ctx.role,
          resolvedTools: bridgeToolsResolved,
          runId: ctx.runId,
          transport: useLinuxBwrapUds ? 'unix' : 'tcp',
          signal: ctx.signal,
          remainingMs: () => Math.max(0, start + ctx.timeoutMs - Date.now()),
          onEvent: (ev) => ctx.onEvent(ev),
        });
        bridgeExtPath = await bridgeSession.writeExtensionFile(
          agentDir,
          useLinuxBwrapUds ? { sandboxSocketPath: LINUX_MCP_BRIDGE_MOUNT_PATH } : undefined,
        );
      } catch (err) {
        bridgeSession = null;
        bridgeExtPath = null;
        const msg = err instanceof Error ? err.message : String(err);
        if (this.fallbackAdapter) {
          return await runFallback(
            'mcp_bridge_setup_failed',
            { error: msg },
            `[pi_worker] MCP bridge creation failed: ${msg}; falling back to generic_agent.\n`,
          );
        }
        throw new Error(`pi_worker MCP bridge creation failed: ${msg}`);
      }
    }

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

    if (bridgeExtPath) {
      piArgs.push('--extension', bridgeExtPath);
    }

    const bridgeNames = bridgeSession ? bridgeSession.tools.map((t) => t.bridgeName) : [];
    const combinedToolNames = Array.from(new Set([...ctx.role.tools, ...bridgeNames]));
    if (combinedToolNames.length > 0) {
      piArgs.push('--tools', combinedToolNames.join(','));
    } else {
      piArgs.push('--no-tools');
    }

    piArgs.push('--system-prompt', frozen.systemPrompt, '-p', piUserPrompt);

    let allowLoopbackPort: number | undefined;
    if (!linuxInferenceBroker) {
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
    }

    const spawnCmd = netnsShimPath && linuxInferenceBroker ? process.execPath : this.piBinary;
    const spawnArgs = netnsShimPath && linuxInferenceBroker
      ? [netnsShimPath, modelsConfigPath, LINUX_INFERENCE_BRIDGE_MOUNT_PATH, resolvedPi, ...piArgs]
      : piArgs;

    const wrapped = await ctx.platform.sandbox.wrapCommand(spawnCmd, spawnArgs, {
      profile: ctx.role.sandbox_profile,
      workdir: ctx.workspace.workdir,
      runDir: ctx.runDir,
      ...(allowLoopbackPort ? { allowLoopbackPort } : {}),
      ...(bridgeSession && bridgeSession.transport === 'tcp' ? { allowLoopbackPorts: [bridgeSession.port] } : {}),
      ...(bridgeSession && bridgeSession.transport === 'unix' && bridgeSession.socketPath
        ? { mcpBridgeSocketPath: bridgeSession.socketPath }
        : {}),
      ...(linuxInferenceBroker ? { inferenceBridgeSocketPath: linuxInferenceBroker.socketPath } : {}),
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
    let toolLoopReason: string | null = null;
    const observedTools: string[] = [];
    const collectedSnippets: string[] = [];
    const toolArgsByCallId = new Map<string, Record<string, unknown> | undefined>();
    const toolResultCollector = new PiToolResultCollector();
    const toolLoopDetector = new PiToolLoopDetector();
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
              if (ev.toolCallId) {
                toolArgsByCallId.set(ev.toolCallId, ev.args);
              }
              if (observedTools.length < 40) {
                const preview = compactArgsPreview(ev.args, 100);
                observedTools.push(`turn ${turns}: ${toolName}${preview ? ` ${preview}` : ''}`);
              }
              ctx.onEvent({ type: 'pi_tool_call', tool: toolName });
              const loopCheck = toolLoopDetector.recordToolCall(toolName, ev.args);
              if (loopCheck.tripped && !toolLoopReason) {
                toolLoopReason = `${loopCheck.reason} (${loopCheck.signature} x${loopCheck.count})`;
                ctx.onEvent({
                  type: 'pi_tool_loop_detected',
                  reason: loopCheck.reason,
                  signature: loopCheck.signature,
                  count: loopCheck.count,
                  turn: turns,
                  toolCalls,
                });
                killProcessGroup(pgid, this.gracefulKillMs);
              }
            } else if (ev.type === 'tool_execution_end') {
              const text = extractPiToolResultText(ev);
              if (text) {
                const callId = ev.toolCallId;
                toolResultCollector.record({
                  turn: turns,
                  toolCallId: callId,
                  toolName: ev.toolName ?? 'unknown',
                  args: callId ? toolArgsByCallId.get(callId) : ev.args,
                  text,
                  isError: ev.isError === true,
                });
              }
            } else if (
              ev.type === 'message_end' &&
              ev.message?.role === 'toolResult'
            ) {
              const text = extractPiToolResultText(ev);
              if (text) {
                const callId = ev.message.toolCallId ?? ev.toolCallId;
                toolResultCollector.record({
                  turn: turns,
                  toolCallId: callId,
                  toolName: ev.message.toolName ?? ev.toolName ?? 'unknown',
                  args: callId ? toolArgsByCallId.get(callId) : undefined,
                  text,
                  isError: ev.message.isError === true,
                });
              }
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
                  if (finalAssistantText) {
                    toolLoopDetector.recordAssistantText();
                    if (collectedSnippets.length < 8) {
                      collectedSnippets.push(finalAssistantText.slice(0, 1200));
                    }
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

    // When pi hits max_turns or a repetitive tool-call loop before emitting its final response,
    // gracefully synthesize a final report from the observations (including bounded tool outputs)
    // already collected instead of discarding the run.
    let synthesizedAfterGracefulStop = false;
    const stopTrigger = toolLoopReason
      ? `repetitive tool-call loop detected (${toolLoopReason})`
      : maxTurnsExceeded
        ? `tool-call budget (${ctx.role.max_turns} turns) reached`
        : null;
    if (stopTrigger) {
      try {
        const traceSummary = buildPiSynthesisTraceSummary({
          task: ctx.request.task,
          workdir: ctx.workspace.workdir,
          toolCalls,
          observedTools,
          toolResults: toolResultCollector.getEntries(),
          collectedSnippets,
          prePipelineSummaryText: ctx.prePipelineSummaryText,
        });

        const synthResp = await ctx.backend.chatCompletion(
          {
            model: ctx.capability.model_id,
            messages: [
              { role: 'system', content: frozen.systemPrompt },
              {
                role: 'user',
                content:
                  `Execution stopped early because ${stopTrigger} before a final summary was written. ` +
                  `Synthesize the best possible concise final report now based strictly on the observed tool results and evidence below (do not invent unread paths or facts; note any remaining gaps under Open Questions).\n\n${traceSummary}` +
                  (ctx.assembledContextText ? `\n\n${ctx.assembledContextText}` : ''),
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
          synthesizedAfterGracefulStop = true;
          ctx.onEvent({
            type: toolLoopReason ? 'pi_tool_loop_synthesized' : 'pi_max_turns_synthesized',
            turns,
            maxTurns: ctx.role.max_turns,
            toolCalls,
            ...(toolLoopReason ? { reason: toolLoopReason } : {}),
            observedToolResults: toolResultCollector.getEntries().length,
          });
          await fsp.appendFile(
            workerLogPath,
            `[pi_worker] ${stopTrigger} -> gracefully synthesized final report (${finalAssistantText.length} chars, ${toolResultCollector.getEntries().length} tool result(s))\n`,
            'utf8',
          );
        }
      } catch (synthErr) {
        await fsp.appendFile(
          workerLogPath,
          `[pi_worker] graceful synthesis fallback failed (${stopTrigger}): ${synthErr instanceof Error ? synthErr.message : String(synthErr)}\n`,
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

    if (toolLoopReason && !synthesizedAfterGracefulStop) {
      throw new Error(
        `pi worker aborted due to repetitive tool loop (${toolLoopReason}) before completing final response [tool_loop_detected]`,
      );
    }

    if (maxTurnsExceeded && !synthesizedAfterGracefulStop) {
      throw new Error(
        `pi worker exceeded max_turns (${ctx.role.max_turns}) before completing final response [max_turns_exceeded]`,
      );
    }

    if (!finalAssistantText.trim()) {
      const stderrSummary = stderrChunks.join('').trim().slice(0, 500);
      if (bridgeSession && this.fallbackAdapter && /extension|kdk-mcp-bridge/i.test(stderrSummary)) {
        await bridgeSession.close();
        return await runFallback(
          'mcp_bridge_runtime_failed',
          { stderr: stderrSummary },
          `[pi_worker] pi failed to load MCP bridge extension (${stderrSummary}); falling back to generic_agent.\n`,
        );
      }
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
      effectiveAdapter: 'pi_worker',
      ...(bridgeSession ? { mcpBridgeTools: bridgeSession.tools.length } : {}),
    };

    return {
      rawText: finalAssistantText,
      artifacts: [reportArtifact],
      metrics,
      sandboxed: wrapped.sandboxed,
      sandboxType: wrapped.sandboxType,
    };
    } finally {
      await bridgeSession?.close();
      await linuxInferenceBroker?.close();
      proxySession?.release();
    }
  }
}
