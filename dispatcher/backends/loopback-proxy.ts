import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerSecretForRedaction } from '../core/secret-hygiene.js';
import type {
  BackendFailoverEvent,
  ChatMessage,
  ChatToolDefinition,
  InferenceBackend,
  ReasoningMode,
} from '../core/types.js';
import { BackendHttpError } from './openai-compat.js';

const MAX_PROXY_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface LoopbackProxySessionRegistration {
  runId: string;
  routedBackend: InferenceBackend;
  defaultModelId: string;
  defaultReasoningMode?: ReasoningMode;
  defaultMaxOutputTokens?: number;
  signal?: AbortSignal;
  onFailover?: (event: BackendFailoverEvent) => void;
}

export interface LoopbackProxySessionHandle {
  baseUrl: string;
  apiKey: string;
  port: number;
  release: () => void;
}

interface ActiveSession {
  runId: string;
  token: string;
  routedBackend: InferenceBackend;
  defaultModelId: string;
  defaultReasoningMode?: ReasoningMode;
  defaultMaxOutputTokens?: number;
  signal?: AbortSignal;
  onFailover?: (event: BackendFailoverEvent) => void;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function extractBearerToken(req: IncomingMessage): string {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m?.[1]?.trim() ?? '';
}

async function readProxyJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_PROXY_BODY_BYTES) {
      throw new Error(`Proxy request body exceeds ${MAX_PROXY_BODY_BYTES} byte limit`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

/**
 * In-process OpenAI-compatible Loopback Model Router Proxy (`127.0.0.1:<ephemeralPort>`).
 *
 * Security & operational properties:
 * - Strictly bound to 127.0.0.1 with per-run cryptographically random Bearer tokens.
 * - Keeps real cloud API keys completely off disk and out of sandboxed child processes (`pi_worker`).
 * - Allows `pi_worker` to keep strict `no_net` OS sandbox isolation (`allowLoopbackPort`) even when
 *   the underlying models live on remote cloud HTTPS endpoints (NVIDIA NIM, Groq, OpenRouter, etc.).
 * - Transparently handles both non-streaming JSON and OpenAI SSE (`stream: true`) responses while
 *   delegating key rotation and fallback-chain failover to `ResilientBackendRouter`.
 */
export class LoopbackModelProxy {
  private server: http.Server | null = null;
  private startPromise: Promise<number> | null = null;
  private port = 0;
  private readonly sessions = new Map<string, ActiveSession>();

  public async ensureStarted(): Promise<number> {
    if (this.server && this.port > 0) return this.port;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      srv.on('error', (err) => {
        this.startPromise = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== 'number') {
          srv.close();
          this.startPromise = null;
          reject(new Error('Failed to bind LoopbackModelProxy to 127.0.0.1'));
          return;
        }
        srv.unref();
        this.server = srv;
        this.port = addr.port;
        resolve(this.port);
      });
    });

    return this.startPromise;
  }

  public async registerRunSession(
    params: LoopbackProxySessionRegistration,
  ): Promise<LoopbackProxySessionHandle> {
    const port = await this.ensureStarted();
    const token = `kdk_proxy_${randomBytes(24).toString('hex')}`;
    registerSecretForRedaction(token);
    const session: ActiveSession = {
      runId: params.runId,
      token,
      routedBackend: params.routedBackend,
      defaultModelId: params.defaultModelId,
      defaultReasoningMode: params.defaultReasoningMode,
      defaultMaxOutputTokens: params.defaultMaxOutputTokens,
      signal: params.signal,
      onFailover: params.onFailover,
    };
    this.sessions.set(token, session);
    return {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: token,
      port,
      release: () => {
        this.sessions.delete(token);
      },
    };
  }

  public async close(): Promise<void> {
    this.sessions.clear();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    this.startPromise = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private authenticate(req: IncomingMessage): ActiveSession | null {
    const provided = extractBearerToken(req);
    if (!provided) return null;
    for (const [tok, session] of this.sessions.entries()) {
      if (safeTokenEqual(provided, tok)) return session;
    }
    return null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.authenticate(req);
    if (!session) {
      sendJson(res, 401, { error: { message: 'Unauthorized loopback proxy token', type: 'authentication_error' } });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = (req.url ?? '/').split('?', 1)[0] ?? '/';

    if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      sendJson(res, 200, {
        object: 'list',
        data: [
          {
            id: session.defaultModelId,
            object: 'model',
            owned_by: 'kestreldock',
          },
        ],
      });
      return;
    }

    if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
      let body: Record<string, unknown>;
      try {
        body = await readProxyJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: { message: err instanceof Error ? err.message : 'Invalid JSON body', type: 'invalid_request_error' } });
        return;
      }

      const rawMessages = Array.isArray(body['messages']) ? (body['messages'] as ChatMessage[]) : [];
      const rawTools = Array.isArray(body['tools']) ? (body['tools'] as ChatToolDefinition[]) : undefined;
      const toolChoice =
        body['tool_choice'] === 'none'
          ? 'none'
          : rawTools && rawTools.length > 0
            ? 'auto'
            : undefined;
      const maxTokensRaw = body['max_tokens'] ?? body['max_completion_tokens'];
      const maxTokens =
        typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
          ? Math.round(maxTokensRaw)
          : session.defaultMaxOutputTokens;
      const temperature =
        typeof body['temperature'] === 'number' && Number.isFinite(body['temperature'])
          ? body['temperature']
          : 0.1;
      const stream = body['stream'] === true;

      const reqAbort = new AbortController();
      req.once('close', () => {
        if (!res.writableEnded) reqAbort.abort();
      });
      const combinedSignal = session.signal
        ? AbortSignal.any([session.signal, reqAbort.signal])
        : reqAbort.signal;

      try {
        const completion = await session.routedBackend.chatCompletion(
          {
            model: typeof body['model'] === 'string' && body['model'].trim() ? body['model'].trim() : session.defaultModelId,
            messages: rawMessages,
            ...(rawTools && rawTools.length > 0 ? { tools: rawTools, toolChoice } : {}),
            reasoningMode: session.defaultReasoningMode,
            maxTokens,
            temperature,
            onFailover: session.onFailover,
          },
          combinedSignal,
        );

        const id = `chatcmpl_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);
        const finishReason = completion.finishReason ?? (completion.toolCalls?.length ? 'tool_calls' : 'stop');
        const usage = {
          prompt_tokens: completion.usage.promptTokens,
          completion_tokens: completion.usage.completionTokens,
          total_tokens: completion.usage.totalTokens || (completion.usage.promptTokens + completion.usage.completionTokens),
          ...(completion.usage.cachedTokens > 0
            ? { prompt_tokens_details: { cached_tokens: completion.usage.cachedTokens } }
            : {}),
          ...(completion.usage.reasoningTokens > 0
            ? { completion_tokens_details: { reasoning_tokens: completion.usage.reasoningTokens } }
            : {}),
        };

        if (stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          // Chunk 1: assistant role + content / tool_calls
          const delta: Record<string, unknown> = { role: 'assistant' };
          if (completion.content) delta['content'] = completion.content;
          if (completion.reasoningContent) delta['reasoning_content'] = completion.reasoningContent;
          if (completion.toolCalls && completion.toolCalls.length > 0) {
            delta['tool_calls'] = completion.toolCalls.map((tc, index) => ({
              index,
              id: tc.id,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            }));
          }
          res.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: completion.model,
              choices: [{ index: 0, delta, finish_reason: null }],
            })}\n\n`,
          );
          // Chunk 2: finish_reason + usage
          res.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: completion.model,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              usage,
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        sendJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model: completion.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: completion.content || (completion.toolCalls?.length ? null : ''),
                ...(completion.reasoningContent ? { reasoning_content: completion.reasoningContent } : {}),
                ...(completion.toolCalls && completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
              },
              finish_reason: finishReason,
            },
          ],
          usage,
        });
      } catch (err) {
        const status =
          err instanceof BackendHttpError && typeof err.statusCode === 'number'
            ? err.statusCode
            : 502;
        sendJson(res, status, {
          error: {
            message: err instanceof Error ? err.message : String(err),
            type: err instanceof BackendHttpError ? err.kind : 'upstream_error',
          },
        });
      }
      return;
    }

    sendJson(res, 404, { error: { message: `Unsupported proxy route: ${method} ${pathname}` } });
  }
}
