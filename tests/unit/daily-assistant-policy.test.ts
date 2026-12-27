import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleAgentsRoutes } from '../../dispatcher/web/routes/agents.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';

const PROJECT_ROOT = process.cwd();

test('Agent catalog separates daily General Assistant from built-in role subagents', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-daily-registry-'));
  try {
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, {
      userRolesDir: path.join(tmp, 'empty-user-roles'),
    });
    const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'));
    registry.registerAgent({ id: 'local_default_assistant', version: '1.0.0', owner: 'local', role: 'coding/scout' });
    registry.registerAgent({ id: 'local_custom_subagent', version: '1.0.0', owner: 'local', role: 'coding/scout', chat_exposure: 'subagent' });
    const exposure = (entry: unknown) => (entry as Record<string, unknown> | undefined)?.['chat_exposure'];
    const general = registry.getAgent('general-assistant');
    assert.equal(general?.role, 'general/researcher');
    assert.equal(exposure(general), 'assistant');
    assert.equal(general?.effective_enabled, true);
    assert.equal(exposure(registry.getAgent('builtin:coding/scout')), 'subagent');
    assert.equal(exposure(registry.getAgent('local_default_assistant')), 'assistant');
    assert.equal(exposure(registry.getAgent('local_custom_subagent')), 'subagent');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeService(chatExposure?: 'assistant' | 'subagent') {
  const writes: Array<Record<string, unknown>> = [];
  let dispatchCalls = 0;
  const stateStore = {
    listRecentChatMessages: () => [],
    appendChatMessage: (input: Record<string, unknown>) => {
      writes.push(input);
      return { id: writes.length, ...input };
    },
  } as unknown as StateStore;
  const service = new AgentTeamService({
    stateStore,
    resolveAgentTarget: (targetId: string) => ({ roleId: 'coding/scout', agentId: targetId, ...(chatExposure ? { chatExposure } : {}) }),
    dispatchTask: async () => {
      dispatchCalls++;
      return { run_id: 'run_ok', status: 'succeeded', result: { summary: 'OK' }, summary: 'OK' } as ScheduledTaskView;
    },
    getTaskAsync: async () => null,
    defaultWorkspace: () => PROJECT_ROOT,
  });
  return { service, writes, countDispatch: () => dispatchCalls };
}

test('direct chat rejects registry subagents before writing any message, including existing threads', async () => {
  for (const threadId of [undefined, 'chat_existing']) {
    const { service, writes, countDispatch } = makeService('subagent');
    await assert.rejects(
      service.sendChatMessage({ ...(threadId ? { threadId } : {}), targetKind: 'agent', targetId: 'builtin:coding/scout', message: 'hi' }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'agent_is_subagent_only',
    );
    assert.equal(writes.length, 0);
    assert.equal(countDispatch(), 0);
  }
});

test('direct chat still permits assistant-exposed targets', async () => {
  const { service, writes, countDispatch } = makeService('assistant');
  const result = await service.sendChatMessage({ targetKind: 'agent', targetId: 'general-assistant', message: '你好' });
  assert.equal(result.assistantMessage.content, 'OK');
  assert.equal(writes.length, 2);
  assert.equal(countDispatch(), 1);
});

function routeContext(method: string, pathname: string, body: unknown, dispatcher: unknown) {
  const payload = { status: 0, text: '' };
  const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    end(chunk?: string) { if (chunk) payload.text += chunk; },
  } as unknown as ServerResponse;
  const url = new URL(`http://localhost${pathname}`);
  const ctx = { req, res, method, url, pathname, apiPrincipal: null, dispatcher } as unknown as WebRouteContext;
  return { ctx, payload };
}

test('PUT /api/agents/:id rejects invalid chat_exposure with 400 instead of resetting', async () => {
  const inputs: Array<Record<string, unknown>> = [];
  const fakeDispatcher = {
    upsertAgent: (input: Record<string, unknown>) => { inputs.push(input); return input; },
  };
  const invalid = routeContext('PUT', '/api/agents/my_helper', { role: 'coding/scout', chat_exposure: 'Assistant' }, fakeDispatcher);
  await handleAgentsRoutes(invalid.ctx);
  assert.equal(invalid.payload.status, 400);
  assert.equal(inputs.length, 0);

  const valid = routeContext('PUT', '/api/agents/my_helper', { role: 'coding/scout', chat_exposure: 'subagent' }, fakeDispatcher);
  await handleAgentsRoutes(valid.ctx);
  assert.equal(valid.payload.status, 200);
  assert.equal(inputs[0]?.['chat_exposure'], 'subagent');
});

test('POST /api/agent-chat/send preserves agent_is_subagent_only error code', async () => {
  const fakeDispatcher = {
    agentTeams: {
      sendChatMessage: async () => { throw new PolicyViolationError('agent_is_subagent_only', 'subagent cannot direct chat'); },
    },
  };
  const { ctx, payload } = routeContext('POST', '/api/agent-chat/send', { target_kind: 'agent', target_id: 'builtin:coding/scout', message: 'hi' }, fakeDispatcher);
  await handleTeamsRoutes(ctx);
  const body = JSON.parse(payload.text);
  assert.equal(payload.status, 403);
  assert.equal(body.error.code, 'agent_is_subagent_only');
});
