import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server as McpSdkServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { OpsHubClient, OpsHubClientError } from '../../dispatcher/core/ops-hub-client.js';

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  body: unknown;
}

interface StubTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

interface StubServerOptions {
  tools?: StubTool[];
  /** When set, requests without this Bearer token get a 401 JSON-RPC error. */
  requireToken?: string;
  /** Raw override for the callTool result (isError payloads, token leaks, ...). */
  callToolOverride?: (toolName: string, args: Record<string, unknown>) => unknown;
  /** Invoked for every POST after JSON body parsing, before MCP handling. */
  onPost?: (recorded: RecordedRequest) => void;
}

interface StubServer {
  baseUrl: string;
  recorded: RecordedRequest[];
  close: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  // unref() so deliberately-slow stub handlers never hold the test process open.
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

async function startStubHubServer(options: StubServerOptions = {}): Promise<StubServer> {
  const recorded: RecordedRequest[] = [];
  const httpServer: Server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url) {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        let body: unknown = null;
        try {
          body = JSON.parse(raw);
        } catch {
          res.writeHead(400).end('bad json');
          return;
        }
        const entry: RecordedRequest = {
          method: req.method,
          url: req.url,
          authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          body,
        };
        recorded.push(entry);
        options.onPost?.(entry);

        const id = (body as { id?: number | string }).id ?? 0;
        if (options.requireToken && entry.authorization !== `Bearer ${options.requireToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Unauthorized' } }));
          return;
        }

        const server = new McpSdkServer({ name: 'stub-ops-hub', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: (options.tools ?? []).map((tool) => ({
            name: tool.name,
            description: `stub ${tool.name}`,
            inputSchema: { type: 'object' as const, properties: {} },
          })),
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request) => {
          const toolName = request.params.name;
          const args = (request.params.arguments ?? {}) as Record<string, unknown>;
          if (options.callToolOverride) {
            return options.callToolOverride(toolName, args) as never;
          }
          const tool = (options.tools ?? []).find((candidate) => candidate.name === toolName);
          if (!tool) {
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    { error: { code: 'unknown_tool', message: `Unknown MCP tool: ${toolName}` } },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
          const payload = await tool.handler(args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
        });

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    recorded,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
}

function expectOpsHubError(err: unknown, code: string): OpsHubClientError {
  assert.ok(err instanceof OpsHubClientError, `expected OpsHubClientError, got: ${String(err)}`);
  assert.equal(err.code, code);
  return err;
}

describe('OpsHubClient', () => {
  it('sends the Bearer token on initialize and returns parsed JSON from callToolJson', async (t) => {
    const hub = await startStubHubServer({
      tools: [
        {
          name: 'ops_fleet_snapshot',
          handler: (args) => ({ ok: true, refresh: args['refresh'] === true, nodes: ['n1', 'n2'] }),
        },
      ],
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-live-abcdef123456' });
    t.after(() => client.close());

    const result = await client.callToolJson<{ ok: boolean; refresh: boolean; nodes: string[] }>(
      'ops_fleet_snapshot',
      { refresh: true },
    );
    assert.deepEqual(result, { ok: true, refresh: true, nodes: ['n1', 'n2'] });

    const initialize = hub.recorded.find((entry) => (entry.body as { method?: string }).method === 'initialize');
    assert.ok(initialize, 'expected an initialize request');
    assert.equal(initialize.authorization, 'Bearer tok-live-abcdef123456');
    const toolCall = hub.recorded.find((entry) => (entry.body as { method?: string }).method === 'tools/call');
    assert.ok(toolCall, 'expected a tools/call request');
    assert.equal(toolCall.authorization, 'Bearer tok-live-abcdef123456');
  });

  it('normalizes hubUrl with trailing slashes or existing /mcp path', async (t) => {
    const hub = await startStubHubServer({
      tools: [{ name: 'ops_ping', handler: () => ({ pong: true }) }],
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: `${hub.baseUrl}/mcp/`, token: 'tok-urlnorm-12345678' });
    t.after(() => client.close());

    const result = await client.callToolJson<{ pong: boolean }>('ops_ping', {});
    assert.deepEqual(result, { pong: true });
    for (const entry of hub.recorded) {
      assert.equal(entry.url, '/mcp');
    }
  });

  it('classifies KestrelDock unknown_tool payloads as hub_ops_tools_unavailable', async (t) => {
    const hub = await startStubHubServer();
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-unknown-12345678' });
    t.after(() => client.close());

    await assert.rejects(
      client.callToolJson('ops_fleet_snapshot', {}),
      (err: unknown) => expectOpsHubError(err, 'hub_ops_tools_unavailable').code === 'hub_ops_tools_unavailable',
    );
  });

  it('rejects with hub_unreachable when the call exceeds timeoutMs', async (t) => {
    const hub = await startStubHubServer({
      tools: [
        {
          name: 'ops_slow',
          handler: async () => {
            await sleep(5_000);
            return { late: true };
          },
        },
      ],
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-slow-1234567890' });
    t.after(() => client.close());

    const started = Date.now();
    await assert.rejects(
      client.callToolJson('ops_slow', {}, { timeoutMs: 400 }),
      (err: unknown) => expectOpsHubError(err, 'hub_unreachable').code === 'hub_unreachable',
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `expected rejection within 2s, took ${elapsed}ms`);
  });

  it('rejects with hub_unreachable for unreachable ports', async (t) => {
    const client = new OpsHubClient({ hubUrl: 'http://127.0.0.1:1', token: 'tok-down-123456789', timeoutMs: 1_000 });
    t.after(() => client.close());
    await assert.rejects(
      client.callToolJson('ops_fleet_snapshot', {}),
      (err: unknown) => expectOpsHubError(err, 'hub_unreachable').code === 'hub_unreachable',
    );
  });

  it('rejects with hub_auth_failed when the hub returns 401', async (t) => {
    const hub = await startStubHubServer({ requireToken: 'tok-expected-12345678' });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-wrong-1234567890' });
    t.after(() => client.close());
    await assert.rejects(
      client.callToolJson('ops_fleet_snapshot', {}),
      (err: unknown) => expectOpsHubError(err, 'hub_auth_failed').code === 'hub_auth_failed',
    );
  });

  it('redacts the raw token from error messages returned by the hub', async (t) => {
    const token = 'tok-leak-check-987654321';
    const hub = await startStubHubServer({
      callToolOverride: () => ({
        isError: true,
        content: [{ type: 'text', text: `invalid grant: token ${token} was rejected by upstream` }],
      }),
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token });
    t.after(() => client.close());

    let caught: unknown;
    try {
      await client.callToolJson('ops_fleet_snapshot', {});
    } catch (err) {
      caught = err;
    }
    const failure = expectOpsHubError(caught, 'hub_mcp_tool_error');
    assert.ok(!failure.message.includes(token), `error message leaked the token: ${failure.message}`);
  });

  it('throws hub_mcp_invalid_response when tool text is not JSON', async (t) => {
    const hub = await startStubHubServer({
      callToolOverride: () => ({ content: [{ type: 'text', text: 'not json at all' }] }),
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-invalid-12345678' });
    t.after(() => client.close());
    await assert.rejects(
      client.callToolJson('ops_fleet_snapshot', {}),
      (err: unknown) => expectOpsHubError(err, 'hub_mcp_invalid_response').code === 'hub_mcp_invalid_response',
    );
  });

  it('prefers structuredContent when the hub provides it', async (t) => {
    const hub = await startStubHubServer({
      callToolOverride: () => ({
        structuredContent: { structured: true },
        content: [{ type: 'text', text: '{"structured":false}' }],
      }),
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-struct-123456789' });
    t.after(() => client.close());
    const result = await client.callToolJson<{ structured: boolean }>('ops_fleet_snapshot', {});
    assert.deepEqual(result, { structured: true });
  });

  it('close() is idempotent and safe before connect', async (t) => {
    const hub = await startStubHubServer();
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-close-1234567890' });
    await client.close();
    await client.close();
    await assert.rejects(
      client.callToolJson('ops_fleet_snapshot', {}),
      (err: unknown) => err instanceof OpsHubClientError,
    );
  });

  it('keeps the shared transport usable after a per-call timeout (no leaked abort signal)', async (t) => {
    const hub = await startStubHubServer({
      tools: [
        {
          name: 'ops_slow_then_fast',
          handler: async (args) => {
            if (args['slow'] === true) {
              await sleep(5_000);
            }
            return { ok: true, slow: args['slow'] === true };
          },
        },
      ],
    });
    t.after(() => hub.close());
    const client = new OpsHubClient({ hubUrl: hub.baseUrl, token: 'tok-reuse-1234567890' });
    t.after(() => client.close());

    await assert.rejects(client.callToolJson('ops_slow_then_fast', { slow: true }, { timeoutMs: 300 }));
    const result = await client.callToolJson<{ ok: boolean; slow: boolean }>('ops_slow_then_fast', { slow: false });
    assert.deepEqual(result, { ok: true, slow: false });
  });
});

describe('OpsHubClient SDK interop sanity (raw client, no OpsHubClient)', () => {
  it('confirms the stub hub works with the stock SDK client', async (t) => {
    const hub = await startStubHubServer({
      tools: [{ name: 'ops_ping', handler: () => ({ pong: true }) }],
    });
    t.after(() => hub.close());
    const client = new Client({ name: 'raw-sanity', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${hub.baseUrl}/mcp`));
    await client.connect(transport);
    t.after(async () => {
      await client.close();
    });
    const result = await client.callTool({ name: 'ops_ping', arguments: {} });
    assert.equal(result.isError, undefined);
  });
});
