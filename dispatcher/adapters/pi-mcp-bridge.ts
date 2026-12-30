import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type {
  McpToolExecutor,
  ResolvedMcpTool,
  RoleDefinition,
  RoleMcpToolBinding,
} from '../core/types.js';

export interface PreparedBridgeTool {
  bridgeName: string;
  qualifiedName: string;
  serverId: string;
  toolName: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: Record<string, unknown>;
}

export interface PiMcpBridgeOptions {
  mcpPool: McpToolExecutor;
  role: RoleDefinition;
  resolvedTools: ResolvedMcpTool[];
  runId: string;
  signal?: AbortSignal;
  maxCallsPerRun?: number;
  maxTextChars?: number;
  remainingMs?: () => number;
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface BridgeToolCallResponse {
  ok: boolean;
  text: string;
  isError?: boolean;
}

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function normalizeBridgeParameters(inputSchema: unknown): Record<string, unknown> {
  const base =
    inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
      ? (JSON.parse(JSON.stringify(inputSchema)) as Record<string, unknown>)
      : {};
  delete base['$schema'];
  delete base['$id'];
  base['type'] = 'object';
  if (!base['properties'] || typeof base['properties'] !== 'object' || Array.isArray(base['properties'])) {
    base['properties'] = {};
  }
  return base;
}

export function preparePiBridgeToolSpecs(resolvedTools: readonly ResolvedMcpTool[]): PreparedBridgeTool[] {
  const used = new Set<string>();
  const specs: PreparedBridgeTool[] = [];
  for (const tool of resolvedTools) {
    let candidate = tool.qualifiedName.replace(/[^a-zA-Z0-9_]/g, '_') || 'mcp_tool';
    if (candidate.length > 64) {
      const hash = crypto.createHash('sha256').update(tool.qualifiedName).digest('hex').slice(0, 10);
      candidate = `${candidate.slice(0, 53)}_${hash}`;
    }
    if (used.has(candidate)) {
      const hash = crypto.createHash('sha256').update(`${tool.serverId}\0${tool.toolName}`).digest('hex').slice(0, 8);
      candidate = `${candidate.slice(0, 55)}_${hash}`;
    }
    used.add(candidate);
    const cleanDesc = (tool.description || `${tool.serverId}/${tool.toolName}`).replace(/\s+/g, ' ').trim();
    specs.push({
      bridgeName: candidate,
      qualifiedName: tool.qualifiedName,
      serverId: tool.serverId,
      toolName: tool.toolName,
      label: `${tool.serverId}/${tool.toolName}`,
      description: tool.description?.trim() || `MCP tool ${tool.toolName} from server ${tool.serverId}`,
      promptSnippet: cleanDesc.slice(0, 100),
      parameters: normalizeBridgeParameters(tool.inputSchema),
    });
  }
  return specs;
}

function roleAllowsMcpTool(
  bindings: readonly RoleMcpToolBinding[] | undefined,
  serverId: string,
  toolName: string,
): boolean {
  if (!bindings || bindings.length === 0) return false;
  for (const b of bindings) {
    if (b.server !== serverId) continue;
    if (b.allow.includes('*') || b.allow.includes(toolName)) return true;
  }
  return false;
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars || maxChars < 200) return text.slice(0, Math.max(0, maxChars));
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = Math.max(50, Math.floor(maxChars * 0.22));
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n… [middle truncated: ${omitted} chars omitted] …\n${text.slice(text.length - tailChars)}`;
}

export function buildPiMcpBridgeExtensionSource(input: {
  url: string;
  token: string;
  tools: readonly PreparedBridgeTool[];
}): string {
  const config = JSON.stringify({
    url: input.url,
    token: input.token,
    tools: input.tools.map((t) => ({
      bridgeName: t.bridgeName,
      label: t.label,
      description: t.description,
      promptSnippet: t.promptSnippet,
      parameters: t.parameters,
    })),
  });
  return `// Auto-generated per-run KestrelDock MCP bridge extension. Do not edit.
const CONFIG = ${config};

export default function (pi) {
  for (const t of CONFIG.tools) {
    pi.registerTool({
      name: t.bridgeName,
      label: t.label,
      description: t.description,
      promptSnippet: t.promptSnippet,
      parameters: t.parameters,
      async execute(_toolCallId, params, signal) {
        try {
          const res = await fetch(CONFIG.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + CONFIG.token,
            },
            body: JSON.stringify({ tool: t.bridgeName, args: params ?? {} }),
            signal: signal ?? undefined,
          });
          if (!res.ok) {
            return {
              content: [{ type: 'text', text: 'MCP bridge rejected by host (HTTP ' + res.status + ')' }],
              isError: true,
            };
          }
          const data = await res.json();
          const ok = Boolean(data && data.ok && !data.isError);
          const text = typeof data?.text === 'string' && data.text
            ? data.text
            : (ok ? '(empty MCP result)' : 'MCP tool returned an error');
          return {
            content: [{ type: 'text', text }],
            ...(ok ? {} : { isError: true }),
          };
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          return {
            content: [{ type: 'text', text: 'MCP bridge call failed: ' + msg }],
            isError: true,
          };
        }
      },
    });
  }
}
`;
}

export class PiMcpBridgeSession {
  public readonly port: number;
  public readonly url: string;
  public readonly token: string;
  public readonly tools: PreparedBridgeTool[];
  public readonly maxCallsPerRun: number;

  private readonly options: PiMcpBridgeOptions;
  private readonly server: http.Server;
  private readonly abortController = new AbortController();
  private readonly specByBridgeName = new Map<string, PreparedBridgeTool>();
  private readonly cache = new Map<string, string>();
  private callsExecuted = 0;
  private closed = false;

  private constructor(options: PiMcpBridgeOptions, server: http.Server) {
    this.options = options;
    this.server = server;
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('MCP bridge server failed to bind loopback port');
    }
    this.port = addr.port;
    this.url = `http://127.0.0.1:${this.port}/mcp`;
    this.token = crypto.randomBytes(24).toString('hex');
    this.tools = preparePiBridgeToolSpecs(options.resolvedTools);
    for (const t of this.tools) this.specByBridgeName.set(t.bridgeName, t);
    this.maxCallsPerRun =
      options.maxCallsPerRun ?? Math.max(4, Math.min(24, (options.role.max_turns || 14) * 2));
  }

  public static async create(options: PiMcpBridgeOptions): Promise<PiMcpBridgeSession> {
    options.mcpPool.assertRoleBindingsAllowed(options.role);
    let instance: PiMcpBridgeSession | null = null;
    const server = http.createServer((req, res) => {
      void instance?.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    instance = new PiMcpBridgeSession(options, server);
    return instance;
  }

  public get bridgeToken(): string {
    return this.token;
  }

  public async writeExtensionFile(dir: string): Promise<string> {
    await fsp.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, 'kdk-mcp-bridge.ts');
    await fsp.writeFile(filePath, buildPiMcpBridgeExtensionSource({
      url: this.url,
      token: this.token,
      tools: this.tools,
    }), { encoding: 'utf8', mode: 0o600 });
    await fsp.chmod(filePath, 0o600);
    return filePath;
  }

  public get combinedSignal(): AbortSignal {
    return this.options.signal
      ? AbortSignal.any([this.options.signal, this.abortController.signal])
      : this.abortController.signal;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const respond = (status: number, body: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (this.closed || req.url !== '/mcp' || req.method !== 'POST') {
        respond(404, { error: 'not_found' });
        req.resume();
        return;
      }
      const expected = Buffer.from(`Bearer ${this.token}`);
      const actual = Buffer.from(typeof req.headers.authorization === 'string' ? req.headers.authorization : '');
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        respond(401, { error: 'unauthorized' });
        req.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_REQUEST_BODY_BYTES) {
          respond(413, { error: 'payload_too_large' });
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        respond(400, { error: 'invalid_json' });
        return;
      }
      const toolName = typeof parsed['tool'] === 'string' ? parsed['tool'] : '';
      const rawArgs = parsed['args'];
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const result = await this.executeBridgedCall(toolName, args);
      respond(200, { ...result });
    } catch (err) {
      respond(500, { ok: false, isError: true, text: err instanceof Error ? err.message : String(err) });
    }
  }

  public async executeBridgedCall(
    bridgeToolName: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolCallResponse> {
    if (this.closed) {
      return { ok: false, isError: true, text: 'MCP bridge session is closed.' };
    }
    const spec = this.specByBridgeName.get(bridgeToolName);
    if (!spec || !roleAllowsMcpTool(this.options.role.mcp_tools, spec.serverId, spec.toolName)) {
      this.options.onEvent?.({
        type: 'mcp_bridge_denied',
        reason: 'tool_not_allowlisted',
        bridge_tool: bridgeToolName,
        runId: this.options.runId,
      });
      return {
        ok: false,
        isError: true,
        text: `MCP tool '${bridgeToolName}' is not in this role's allowlist. Use only the provided tools.`,
      };
    }
    if (this.combinedSignal.aborted) {
      return { ok: false, isError: true, text: 'Task is cancelled or timed out; MCP call aborted.' };
    }

    const dedupKey = `${spec.serverId}:${spec.toolName}:${canonicalJson(args)}`;
    const cached = this.cache.get(dedupKey);
    if (cached !== undefined) {
      this.options.onEvent?.({
        type: 'mcp_tool_deduped',
        server: spec.serverId,
        tool: spec.toolName,
        via: 'pi_mcp_bridge',
      });
      return {
        ok: true,
        text: `[Cached result from identical '${spec.qualifiedName}' call earlier in this run — do not repeat unchanged queries.]\n${cached}`,
      };
    }

    if (this.callsExecuted >= this.maxCallsPerRun) {
      this.options.onEvent?.({
        type: 'mcp_tool_limit_reached',
        server: spec.serverId,
        tool: spec.toolName,
        limit: this.maxCallsPerRun,
        via: 'pi_mcp_bridge',
      });
      return {
        ok: false,
        isError: true,
        text: `Per-run MCP call ceiling reached (${this.maxCallsPerRun} calls). External MCP calls are paused for the rest of this run; finish using already-gathered outputs.`,
      };
    }

    this.callsExecuted += 1;
    this.options.onEvent?.({
      type: 'mcp_tool_call_start',
      server: spec.serverId,
      tool: spec.toolName,
      via: 'pi_mcp_bridge',
    });

    const signal = this.combinedSignal;
    const remainingMs = this.options.remainingMs?.();
    const timeoutMs =
      remainingMs !== undefined && Number.isFinite(remainingMs) ? Math.max(1000, Math.floor(remainingMs)) : undefined;

    try {
      const callRes = await this.options.mcpPool.callTool(spec.serverId, spec.toolName, args, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        signal,
      });
      const ok = Boolean(callRes.ok && !callRes.isError);
      const text = truncateMiddle(
        String(callRes.text ?? ''),
        this.options.maxTextChars ?? 30_000,
      ) || (ok ? '(empty MCP result)' : 'MCP tool returned an error');
      if (ok && (!callRes.images || callRes.images.length === 0)) {
        this.cache.set(dedupKey, text);
      }
      return { ok, text, ...(ok ? {} : { isError: true }) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, isError: true, text: `MCP tool ${spec.serverId}/${spec.toolName} failed: ${msg}` };
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortController.abort();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }
}
