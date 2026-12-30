import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';

async function callSend(body: Record<string, unknown>) {
  const payload: { status: number; body: string } = { status: 0, body: '' };
  const received: Array<Record<string, unknown>> = [];
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  req.method = 'POST';
  req.url = '/api/agent-chat/send';
  (req as unknown as Record<string, unknown>)['headers'] = { 'content-type': 'application/json' };
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() {},
    end(chunk?: string | Buffer) { if (chunk) payload.body = chunk.toString(); },
  } as unknown as ServerResponse;
  const ctx = {
    req, res, method: 'POST', url: new URL('http://localhost/api/agent-chat/send'), pathname: '/api/agent-chat/send',
    apiPrincipal: null,
    dispatcher: {
      agentTeams: {
        sendChatMessage: async (input: Record<string, unknown>) => {
          received.push(input);
          return { threadId: 't1', userMessage: {}, assistantMessage: {} };
        },
      },
    },
  } as unknown as WebRouteContext;
  const handled = await handleTeamsRoutes(ctx);
  assert.equal(handled, true);
  return { status: payload.status, body: payload.body ? JSON.parse(payload.body) : {}, received };
}

test('POST /api/agent-chat/send validates and passes reasoning_mode to sendChatMessage', async () => {
  const high = await callSend({ target_kind: 'agent', target_id: 'general-assistant', message: 'hi', reasoning_mode: 'high' });
  assert.equal(high.status, 200);
  assert.equal(high.received.length, 1);
  assert.equal(high.received[0]!['reasoningMode'], 'high');

  const bad = await callSend({ target_kind: 'agent', target_id: 'general-assistant', message: 'hi', reasoning_mode: 'ultra' });
  assert.equal(bad.status, 400);
  assert.equal(bad.received.length, 0);

  const omitted = await callSend({ target_kind: 'agent', target_id: 'general-assistant', message: 'hi' });
  assert.equal(omitted.status, 200);
  assert.equal(omitted.received[0]!['reasoningMode'], undefined);
});

test('agent-team-service threads reasoningMode into dispatch request and message metadata', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'dispatcher/core/agent-team-service.ts'), 'utf8');
  assert.match(src, /reasoning_mode:\s*params\.reasoningMode|params\.reasoningMode\s*\?\s*\{\s*reasoning_mode/);
  assert.match(src, /input\.reasoningMode\s*\?\s*\{\s*reasoningMode:\s*input\.reasoningMode/);
});
