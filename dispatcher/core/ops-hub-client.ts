import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { registerSecretForRedaction, redactSensitiveText } from './secret-hygiene.js';

export interface OpsHubClientOptions {
  hubUrl: string;
  token: string;
  timeoutMs?: number;
  clientLabel?: string;
}

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

export class OpsHubClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OpsHubClientError';
    this.code = code;
  }
}

/** Mirrors node-federation.ts buildMcpEndpointUrl: strip trailing slashes, keep an existing /mcp path. */
export function buildHubEndpointUrl(hubUrl: string): URL {
  const base = new URL(hubUrl);
  const cleanPath = base.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/mcp')) {
    return new URL(`${base.origin}${cleanPath}`);
  }
  return new URL(`${base.origin}${cleanPath}/mcp`);
}

const AUTH_FAILED_RE = /\b(401|403)\b|unauthorized|forbidden/i;
const UNKNOWN_TOOL_RE = /unknown_tool|unknown tool|tool not found|tool \S+ not found|method not found|-32601/i;
const UNREACHABLE_RE =
  /econnrefused|econnreset|etimedout|enotfound|eai_again|fetch failed|aborted|abort|timeout|timed out|und_err|socket hang up|network error/i;

function safeMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitiveText(raw || 'unknown error');
}

function errorHttpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'number') {
    return (err as { code: number }).code;
  }
  return undefined;
}

function classifyError(err: unknown, fallbackCode: string): string {
  const status = errorHttpStatus(err);
  const message = safeMessage(err);
  if ((status !== undefined && (status === 401 || status === 403)) || AUTH_FAILED_RE.test(message)) {
    return 'hub_auth_failed';
  }
  if (UNKNOWN_TOOL_RE.test(message)) {
    return 'hub_ops_tools_unavailable';
  }
  if (UNREACHABLE_RE.test(message) || (err instanceof Error && err.name === 'AbortError')) {
    return 'hub_unreachable';
  }
  return fallbackCode;
}

function asOpsHubError(err: unknown, fallbackCode: string): OpsHubClientError {
  if (err instanceof OpsHubClientError) return err;
  return new OpsHubClientError(classifyError(err, fallbackCode), safeMessage(err));
}

function extractTextContent(result: unknown): string | null {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string'
    ) {
      return (item as { text: string }).text;
    }
  }
  return null;
}

/**
 * Minimal MCP Streamable HTTP client for the KestrelDock Ops Hub.
 * Connects lazily, carries the Bearer token on every HTTP request (including
 * initialize and session termination), bounds every HTTP call with a timeout,
 * and classifies failures into stable `.code` values for workflow retry logic.
 */
export class OpsHubClient {
  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly timeoutMs: number;
  private connectPromise: Promise<void> | null = null;
  private closed = false;

  constructor(opts: OpsHubClientOptions) {
    if (!opts.hubUrl || !opts.hubUrl.trim()) {
      throw new OpsHubClientError('hub_unreachable', 'OpsHubClient requires a non-empty hubUrl');
    }
    if (!opts.token) {
      throw new OpsHubClientError('hub_auth_failed', 'OpsHubClient requires a non-empty hub token');
    }
    registerSecretForRedaction(opts.token);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.client = new Client({ name: opts.clientLabel ?? 'kdk-ops-hub-client', version: '1.0.0' });
    // Bound every HTTP call (initialize, tool POSTs, DELETE session teardown)
    // with a fresh AbortSignal per request so a hung Hub can never stall a
    // workflow and a timed-out call never leaks its abort into later calls.
    const fetchWithTimeout: typeof fetch = (input, init) => {
      const signals: AbortSignal[] = [AbortSignal.timeout(this.timeoutMs)];
      if (init?.signal) signals.push(init.signal);
      return fetch(input, { ...init, signal: AbortSignal.any(signals) });
    };
    this.transport = new StreamableHTTPClientTransport(buildHubEndpointUrl(opts.hubUrl), {
      requestInit: { headers: { Authorization: `Bearer ${opts.token}` } },
      fetch: fetchWithTimeout,
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new OpsHubClientError('hub_unreachable', 'OpsHubClient is closed');
    }
    if (!this.connectPromise) {
      this.connectPromise = this.client.connect(this.transport).catch((err: unknown) => {
        this.connectPromise = null;
        throw asOpsHubError(err, 'hub_unreachable');
      });
    }
    return this.connectPromise;
  }

  async callToolJson<T = Record<string, unknown>>(
    toolName: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    await this.ensureConnected();
    const callTimeoutMs = options?.timeoutMs;
    let result: Awaited<ReturnType<Client['callTool']>>;
    try {
      result = await this.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        callTimeoutMs ? { timeout: callTimeoutMs, maxTotalTimeout: callTimeoutMs } : undefined,
      );
    } catch (err) {
      const wrapped = asOpsHubError(err, 'hub_mcp_tool_error');
      if (callTimeoutMs && wrapped.code === 'hub_unreachable' && err instanceof Error &&
          (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out|timeout|aborted/i.test(err.message))) {
        throw new OpsHubClientError(
          'hub_unreachable',
          `Hub tool '${toolName}' timed out after ${callTimeoutMs}ms without confirmed completion; server-side execution outcome may be uncertain`,
        );
      }
      throw wrapped;
    }

    if (result.isError === true) {
      const text = extractTextContent(result);
      const message = redactSensitiveText(text?.trim() || `Hub tool '${toolName}' returned an error result`);
      if (UNKNOWN_TOOL_RE.test(message)) {
        throw new OpsHubClientError('hub_ops_tools_unavailable', message);
      }
      try {
        const parsed = JSON.parse(message) as { error?: { code?: unknown; message?: unknown } | string } | null;
        if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
          const innerCode = typeof parsed.error.code === 'string' && parsed.error.code.trim() ? parsed.error.code.trim() : '';
          const innerMsg = typeof parsed.error.message === 'string' && parsed.error.message.trim() ? parsed.error.message.trim() : '';
          if (innerMsg) {
            throw new OpsHubClientError(innerCode || 'hub_mcp_tool_error', innerMsg);
          }
        }
      } catch (err) {
        if (err instanceof OpsHubClientError) throw err;
      }
      throw new OpsHubClientError('hub_mcp_tool_error', message);
    }

    const structured = (result as { structuredContent?: unknown }).structuredContent;
    if (structured !== null && structured !== undefined && typeof structured === 'object') {
      return structured as T;
    }

    const text = extractTextContent(result);
    if (text !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new OpsHubClientError(
          'hub_mcp_invalid_response',
          `Hub tool '${toolName}' returned non-JSON text content`,
        );
      }
      if (parsed !== null && typeof parsed === 'object') {
        return parsed as T;
      }
      throw new OpsHubClientError(
        'hub_mcp_invalid_response',
        `Hub tool '${toolName}' returned JSON that is not an object or array`,
      );
    }

    throw new OpsHubClientError(
      'hub_mcp_invalid_response',
      `Hub tool '${toolName}' returned no structuredContent or text content`,
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.close();
    } catch {
      // Best-effort teardown; never mask the caller's error path.
    }
    try {
      await this.transport.close();
    } catch {
      // Best-effort teardown.
    }
  }
}
