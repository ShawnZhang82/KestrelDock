import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { AgentRegistry, isSystemOverlayAgentId } from '../../dispatcher/core/agent-registry.js';
import { getEffectiveDelegationConfig } from '../../dispatcher/core/agent-effective-config.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleAgentsRoutes } from '../../dispatcher/web/routes/agents.js';

const PROJECT_ROOT = process.cwd();

function routeContext(method: string, pathname: string, body?: unknown) {
  const payload: { status: number; text: string } = { status: 0, text: '' };
  const chunks = body !== undefined ? [JSON.stringify(body)] : [];
  const req = Readable.from(chunks) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() { /* noop */ },
    end(chunk?: string) { if (chunk) payload.text += String(chunk); },
  } as unknown as ServerResponse;
  const url = new URL(`http://localhost${pathname}`);
  const makeCtx = (dispatcher: unknown) =>
    ({ req, res, method, url, pathname, apiPrincipal: null, dispatcher }) as unknown as WebRouteContext;
  return { payload, makeCtx };
}

function setupFakeDispatcher() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-hier-routes-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, {
    userRolesDir: path.join(tmp, 'user-roles'),
  });
  const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), {
    overlaysPath: path.join(tmp, 'agent-overlays.yaml'),
  });
  let qualityCalls = 0;
  const fake = {
    getTombstonedAgentIds: () => registry.getTombstonedAgentIds(),
    listAgentCatalogView: async () =>
      registry.listAgents().map((a) => ({
        id: a.id,
        chat_exposure: a.chat_exposure,
        has_local_override: a.has_local_override ?? false,
      })),
    getAgentConfig: (id: string) => {
      const full = registry.getEffectiveAgentDefinition(id);
      if (!full) return null;
      const d = full.definition;
      return {
        agent: {
          ...d,
          delegation_enabled: getEffectiveDelegationConfig(d).enabled,
          ...(d.allowed_subagents !== undefined ? { allowed_subagents: [...d.allowed_subagents] } : {}),
          source: full.source,
          has_local_override: full.has_local_override,
          effective_data_policy: d.data_policy ?? roles.get(d.role)?.data_policy,
        },
      };
    },
    restoreAgentDefault: (id: string) => {
      const r = registry.resetAgentOverride(id);
      return { reset: r.reset, id: r.id, agent: fake.getAgentConfig(id) };
    },
    upsertAgent: (input: Parameters<AgentRegistry['upsertAgent']>[0]) => registry.upsertAgent(input),
    deleteAgent: (id: string) => registry.deleteAgent(id),
    registerAgent: (input: unknown) => registry.registerAgent(input),
    getAgentQualityReport: () => {
      qualityCalls++;
      return { ok: true, report: 'quality' };
    },
    isSystemOverlayAgentId,
  };
  return {
    tmp,
    registry,
    fake,
    getQualityCalls: () => qualityCalls,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

test('system agent PUT writes overlay, GET reads full config and catalog exposes tombstones', async () => {
  const ctx = setupFakeDispatcher();
  try {
    const put = routeContext('PUT', `/api/agents/${encodeURIComponent('builtin:coding/scout')}`, {
      description: '改后侦察',
      soul: 'Soul X',
    });
    assert.equal(await handleAgentsRoutes(put.makeCtx(ctx.fake)), true);
    assert.equal(put.payload.status, 200, put.payload.text);
    const entry = ctx.registry.getAgent('builtin:coding/scout');
    assert.equal(entry?.description, '改后侦察');
    assert.equal(entry?.has_local_override, true);
    assert.equal(entry?.chat_exposure, 'subagent');

    const get = routeContext('GET', `/api/agents/${encodeURIComponent('builtin:coding/scout')}`);
    await handleAgentsRoutes(get.makeCtx(ctx.fake));
    assert.equal(get.payload.status, 200);
    assert.equal(JSON.parse(get.payload.text).agent.soul, 'Soul X');

    const miss = routeContext('GET', '/api/agents/missing_agent');
    await handleAgentsRoutes(miss.makeCtx(ctx.fake));
    assert.equal(miss.payload.status, 404);

    const quality = routeContext('GET', '/api/agents/quality');
    await handleAgentsRoutes(quality.makeCtx(ctx.fake));
    assert.equal(quality.payload.status, 200);
    assert.equal(JSON.parse(quality.payload.text).report, 'quality');
    assert.equal(ctx.getQualityCalls(), 1);
  } finally {
    ctx.cleanup();
  }
});

test('system subagent DELETE tombstones, catalog lists tombstones and restore-default recovers', async () => {
  const ctx = setupFakeDispatcher();
  try {
    const del = routeContext('DELETE', `/api/agents/${encodeURIComponent('builtin:coding/scout')}`);
    await handleAgentsRoutes(del.makeCtx(ctx.fake));
    assert.equal(del.payload.status, 200);
    assert.equal(JSON.parse(del.payload.text).tombstoned, true);

    const getAfter = routeContext('GET', `/api/agents/${encodeURIComponent('builtin:coding/scout')}`);
    await handleAgentsRoutes(getAfter.makeCtx(ctx.fake));
    assert.equal(getAfter.payload.status, 404);

    const cat = routeContext('GET', '/api/agents/catalog');
    await handleAgentsRoutes(cat.makeCtx(ctx.fake));
    const catBody = JSON.parse(cat.payload.text);
    assert.ok(catBody.tombstoned_agent_ids.includes('builtin:coding/scout'));

    const restore = routeContext('POST', `/api/agents/${encodeURIComponent('builtin:coding/scout')}/restore-default`, {});
    await handleAgentsRoutes(restore.makeCtx(ctx.fake));
    assert.equal(restore.payload.status, 200, restore.payload.text);
    assert.equal(ctx.registry.getAgent('builtin:coding/scout') !== undefined, true);

    const restoreLocal = routeContext('POST', '/api/agents/local_only_agent/restore-default', {});
    await handleAgentsRoutes(restoreLocal.makeCtx(ctx.fake));
    assert.equal(restoreLocal.payload.status, 400);
  } finally {
    ctx.cleanup();
  }
});

test('general-assistant protected from DELETE, overlay supports data_policy and empty allowed_subagents', async () => {
  const ctx = setupFakeDispatcher();
  try {
    const del = routeContext('DELETE', '/api/agents/general-assistant');
    await handleAgentsRoutes(del.makeCtx(ctx.fake));
    assert.equal(del.payload.status, 409);
    assert.equal(JSON.parse(del.payload.text).error.code, 'builtin_general_assistant_protected');

    const put = routeContext('PUT', '/api/agents/general-assistant', {
      data_policy: 'cloud_allowed',
      allowed_subagents: [],
    });
    await handleAgentsRoutes(put.makeCtx(ctx.fake));
    assert.equal(put.payload.status, 200, put.payload.text);

    const get = routeContext('GET', '/api/agents/general-assistant');
    await handleAgentsRoutes(get.makeCtx(ctx.fake));
    const agent = JSON.parse(get.payload.text).agent;
    assert.equal(agent.data_policy, 'cloud_allowed');
    assert.deepEqual(agent.allowed_subagents, []);
    assert.equal(agent.chat_exposure, 'assistant');
  } finally {
    ctx.cleanup();
  }
});

test('local assistant PUT clears soul/role fallback and rejects invalid data_policy', async () => {
  const ctx = setupFakeDispatcher();
  try {
    const put1 = routeContext('PUT', '/api/agents/custom_daily_x', {
      role: 'general/researcher',
      chat_exposure: 'assistant',
      data_policy: 'cloud_allowed',
      soul: '自定义助手',
    });
    await handleAgentsRoutes(put1.makeCtx(ctx.fake));
    assert.equal(put1.payload.status, 200, put1.payload.text);

    const put2 = routeContext('PUT', '/api/agents/custom_daily_x', { role: '', soul: '' });
    await handleAgentsRoutes(put2.makeCtx(ctx.fake));
    assert.equal(put2.payload.status, 200, put2.payload.text);
    assert.equal(ctx.registry.getAgent('custom_daily_x')?.soul, undefined);
    assert.equal(ctx.registry.getAgent('custom_daily_x')?.role, 'general/researcher');

    const bad = routeContext('PUT', '/api/agents/custom_daily_x', { data_policy: 'public' });
    await handleAgentsRoutes(bad.makeCtx(ctx.fake));
    assert.equal(bad.payload.status, 400);
    assert.equal(JSON.parse(bad.payload.text).error.code, 'invalid_agent');
  } finally {
    ctx.cleanup();
  }
});

test('general-assistant PUT/GET roundtrips model override, extra_tools and max_turns and rejects invalid values', async () => {
  const ctx = setupFakeDispatcher();
  try {
    const put = routeContext('PUT', '/api/agents/general-assistant', {
      model_backend: 'local_primary', model_id: 'model-ga-x', extra_tools: ['office_create_docx'], max_turns: 25,
    });
    await handleAgentsRoutes(put.makeCtx(ctx.fake));
    assert.equal(put.payload.status, 200, put.payload.text);

    const get = routeContext('GET', '/api/agents/general-assistant');
    await handleAgentsRoutes(get.makeCtx(ctx.fake));
    const agent = JSON.parse(get.payload.text).agent as Record<string, unknown>;
    assert.equal(agent['model_backend'], 'local_primary');
    assert.equal(agent['model_id'], 'model-ga-x');
    assert.equal(agent['max_turns'], 25);
    assert.deepEqual(agent['extra_tools'], ['office_create_docx']);

    const badPair = routeContext('PUT', '/api/agents/general-assistant', { model_backend: null });
    await handleAgentsRoutes(badPair.makeCtx(ctx.fake));
    assert.equal(badPair.payload.status, 400);

    const badTurns = routeContext('PUT', '/api/agents/general-assistant', { max_turns: 100 });
    await handleAgentsRoutes(badTurns.makeCtx(ctx.fake));
    assert.equal(badTurns.payload.status, 400);
  } finally {
    ctx.cleanup();
  }
});
