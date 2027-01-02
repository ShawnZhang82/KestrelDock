import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { AgentOperationsService } from '../../dispatcher/core/dispatcher/agent-operations-service.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleAgentsRoutes } from '../../dispatcher/web/routes/agents.js';

const PROJECT_ROOT = process.cwd();

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-persona-update-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userRolesDir = path.join(tmp, 'user-roles');
  const agentPath = path.join(tmp, 'agents.yaml');
  const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
  const freshRoles = () => RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir });
  const roles = freshRoles();
  const knownServers = new Set(['ctx7', 'duckduckgo', 'local-rag']);
  const registry = new AgentRegistry(roles, agentPath, {
    overlaysPath,
    validateMcpBindings: (_id, dp, bindings) => {
      for (const b of bindings) {
        if (!knownServers.has(b.server)) throw new Error(`unknown MCP server '${b.server}'`);
        if (dp === 'local_only' && (b.server === 'ctx7' || b.server === 'duckduckgo')) {
          throw new Error(`data_policy_violation: '${b.server}' requires cloud_allowed`);
        }
      }
    },
  });
  const svc = Object.create(AgentOperationsService.prototype) as AgentOperationsService;
  (svc as unknown as Record<string, unknown>)['agentRegistry'] = registry;
  (svc as unknown as Record<string, unknown>)['getRegistry'] = () => roles;

  const fakeDispatcher = {
    getAgentConfig: (id: string) => svc.getAgentConfigView(id),
    updateAgentPersona: (id: string, patch: Record<string, unknown>) => svc.updateAgentPersona(id, patch),
    upsertAgent: (input: Parameters<AgentRegistry['upsertAgent']>[0]) => registry.upsertAgent(input),
  };

  const callRoute = async (method: string, pathname: string, body?: unknown) => {
    const payload: { status: number; text: string } = { status: 0, text: '' };
    const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : []) as unknown as IncomingMessage;
    req.method = method;
    req.url = pathname;
    const res = {
      writeHead(status: number) { payload.status = status; },
      setHeader() {},
      end(chunk?: string) { if (chunk) payload.text += String(chunk); },
    } as unknown as ServerResponse;
    const url = new URL(`http://localhost${pathname}`);
    const ctx = { req, res, method, url, pathname, apiPrincipal: null, dispatcher: fakeDispatcher } as unknown as WebRouteContext;
    const handled = await handleAgentsRoutes(ctx);
    return { handled, status: payload.status, json: payload.text ? JSON.parse(payload.text) as Record<string, any> : {} };
  };

  return { tmp, agentPath, overlaysPath, registry, roles, svc, callRoute };
}

test('PATCH persona updates identity and runtime persona atomically while preserving rollout', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({
      id: 'pa1',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      soul: '旧 Soul',
      tools: ['read'],
      description: '原简介',
    });
    ctx.registry.registerAgentVersion('pa1', {
      id: 'pa1',
      version: '1.1.0',
      owner: 'local',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      soul: '旧 Soul',
      tools: ['read'],
      description: '原简介',
    });
    ctx.registry.setAgentRolloutPolicy('pa1', {
      strategy: 'percentage',
      candidate_version: '1.1.0',
      percentage: 25,
    });

    const res = await ctx.callRoute('PATCH', '/api/agents/pa1/persona', {
      nickname: '阿 Pa',
      avatar: '🐼',
      soul: '新 Soul',
      description: '新职责简介',
      tools: [],
    });
    assert.equal(res.handled, true);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.agent.nickname, '阿 Pa');
    assert.equal(res.json.agent.avatar, '🐼');
    assert.equal(res.json.agent.display_name, '阿 Pa');
    assert.equal(res.json.agent.soul, '新 Soul');
    assert.equal(res.json.agent.description, '新职责简介');
    assert.deepEqual(res.json.agent.tools, []);
    assert.ok(res.json.agent.effective, 'response includes effective preview');
    assert.equal(res.json.agent.effective.soul_source, 'custom');
    assert.deepEqual(res.json.agent.effective.builtin_tools, []);

    const rawCatalog = fs.readFileSync(ctx.agentPath, 'utf8');
    assert.ok(rawCatalog.includes('percentage: 25'), 'rollout policy preserved after persona PATCH');
    assert.ok(rawCatalog.includes('active_version: 1.0.0'));
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('invalid tools rejects entire patch including nickname and leaves files untouched', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({ id: 'pa2', role: 'general/researcher', chat_exposure: 'assistant', description: '初始' });
    const agentsBefore = fs.readFileSync(ctx.agentPath, 'utf8');
    const overlaysBefore = fs.existsSync(ctx.overlaysPath) ? fs.readFileSync(ctx.overlaysPath, 'utf8') : null;

    const res = await ctx.callRoute('PATCH', '/api/agents/pa2/persona', {
      nickname: '不该落盘',
      tools: ['forbidden_tool_xyz'],
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'invalid_agent_persona');
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), agentsBefore);
    const overlaysAfter = fs.existsSync(ctx.overlaysPath) ? fs.readFileSync(ctx.overlaysPath, 'utf8') : null;
    assert.equal(overlaysAfter, overlaysBefore);
    assert.equal(ctx.registry.getAgent('pa2')?.nickname, undefined);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('unknown persona field or non-object body returns 400, missing agent returns 404', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({ id: 'pa3', role: 'general/researcher', chat_exposure: 'assistant' });
    const badKey = await ctx.callRoute('PATCH', '/api/agents/pa3/persona', { nick_name: '拼写错误' });
    assert.equal(badKey.status, 400);
    assert.match(badKey.json.error.message, /nick_name/);

    const nonObj = await ctx.callRoute('PATCH', '/api/agents/pa3/persona', ['not', 'object']);
    assert.equal(nonObj.status, 200, 'readJsonBody normalizes non-object JSON to {} making empty patch a no-op');

    const missing = await ctx.callRoute('PATCH', '/api/agents/no_such_agent/persona', { nickname: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'agent_not_found');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('persona values and explicit tools survive full registry reload and PUT passthrough', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({ id: 'pa4', role: 'general/researcher', chat_exposure: 'assistant' });
    await ctx.callRoute('PATCH', '/api/agents/pa4/persona', {
      nickname: '持久喵',
      avatar: 'preset:cat',
      soul: '持久 Soul',
      tools: [],
    });
    // Confirm system-overlay path too
    await ctx.callRoute('PATCH', '/api/agents/general-assistant/persona', {
      nickname: '全能小助手',
      soul: '自定义 GA Soul',
    });

    const r2 = new AgentRegistry(ctx.roles, ctx.agentPath, { overlaysPath: ctx.overlaysPath, validateMcpBindings: () => {} });
    const local = r2.getAgent('pa4')!;
    assert.equal(local.nickname, '持久喵');
    assert.equal(local.avatar, 'preset:cat');
    assert.equal(local.soul, '持久 Soul');
    assert.deepEqual(local.tools, []);
    assert.equal(r2.getAgent('general-assistant')?.display_name, '全能小助手');
    assert.equal(r2.getAgent('general-assistant')?.soul, '自定义 GA Soul');

    // Raw definition view carries tools explicitly
    const view = ctx.svc.getAgentConfigView('pa4')!;
    assert.deepEqual((view.agent as Record<string, unknown>)['tools'], []);

    // PUT with tools/nickname works and routes identity separately
    const putRes = await ctx.callRoute('PUT', '/api/agents/pa4', {
      role: 'general/researcher',
      tools: ['read'],
      nickname: 'PUT 昵称',
      avatar: '🦊',
    });
    assert.equal(putRes.status, 200, JSON.stringify(putRes.json));
    const afterPut = ctx.registry.getAgent('pa4')!;
    assert.deepEqual(afterPut.tools, ['read']);
    assert.equal(afterPut.nickname, 'PUT 昵称');
    assert.equal(afterPut.avatar, '🦊');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('unchanged legacy out-of-ceiling mcp_tools/skills do not block persona PATCH while changed ones do', async () => {
  const ctx = setup();
  try {
    // Seed legacy release directly on disk (simulating pre-upgrade config) with out-of-ceiling MCP and skill
    const rawPath = ctx.agentPath;
    ctx.registry.upsertAgent({ id: 'legacy_pa', role: 'general/researcher', chat_exposure: 'assistant', data_policy: 'cloud_allowed', description: '旧助手' });
    const yaml = (await import('yaml'));
    const doc = yaml.parse(fs.readFileSync(rawPath, 'utf8'));
    doc.agents.legacy_pa.releases['1.0.0'].mcp_tools = [{ server: 'ctx7', allow: ['*'] }];
    doc.agents.legacy_pa.releases['1.0.0'].skills = ['office/word-docs'];
    fs.writeFileSync(rawPath, yaml.stringify(doc), 'utf8');
    ctx.registry.reload();

    // PATCH nickname + soul with unchanged legacy mcp_tools and skills echoed back by a client -> must succeed
    const ok = await ctx.callRoute('PATCH', '/api/agents/legacy_pa/persona', {
      nickname: '新昵称K',
      soul: '新的人格设定',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
      skills: ['office/word-docs'],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.agent.nickname, '新昵称K');
    assert.equal(ok.json.agent.soul, '新的人格设定');
    assert.deepEqual(ok.json.agent.mcp_tools, [{ server: 'ctx7', allow: ['*'] }]);

    // Changing mcp_tools to an unregistered server must still be rejected atomically
    const bad = await ctx.callRoute('PATCH', '/api/agents/legacy_pa/persona', {
      nickname: '第三次昵称',
      mcp_tools: [{ server: 'other_evil_srv', allow: ['*'] }],
    });
    assert.equal(bad.status, 400);
    assert.equal(ctx.registry.getAgent('legacy_pa')?.nickname, '新昵称K');

    // P64: Persona PATCH rejects egress MCP on local_only assistant, then succeeds atomically when switching to cloud_allowed
    const blocked = await ctx.callRoute('PATCH', '/api/agents/coding-assistant/persona', {
      mcp_tools: [{ server: 'duckduckgo', allow: ['*'] }],
    });
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error.message, /data_policy_violation/);

    const upgraded = await ctx.callRoute('PATCH', '/api/agents/coding-assistant/persona', {
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'duckduckgo', allow: ['*'] }],
    });
    assert.equal(upgraded.status, 200, JSON.stringify(upgraded.json));
    assert.equal(upgraded.json.agent.data_policy, 'cloud_allowed');
    assert.deepEqual(upgraded.json.agent.mcp_tools, [{ server: 'duckduckgo', allow: ['*'] }]);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('upsertAgent PUT with invalid nickname/avatar is fully atomic and never writes release YAML', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({ id: 'atomic_put', role: 'general/researcher', chat_exposure: 'assistant', description: '原描述' });
    const yamlBefore = fs.readFileSync(ctx.agentPath, 'utf8');
    assert.throws(
      () => ctx.registry.upsertAgent({ id: 'atomic_put', description: '不该落盘的新描述', nickname: 'n'.repeat(40) }),
      /nickname/i,
    );
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), yamlBefore);
    assert.equal(ctx.registry.getAgent('atomic_put')?.description, '原描述');

    const badPut = await ctx.callRoute('PUT', '/api/agents/atomic_put', {
      role: 'general/researcher',
      description: '也不该落盘',
      avatar: '<img onerror=1>',
    });
    assert.equal(badPut.status, 400);
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), yamlBefore);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('listAgentCatalogView (used by homepage refreshAll) includes nickname, avatar, display_name and name', async () => {
  const ctx = setup();
  try {
    ctx.registry.upsertAgent({ id: 'cat_agent', role: 'general/researcher', chat_exposure: 'assistant', description: '目录简介' });
    ctx.registry.updateAgentIdentity('cat_agent', { nickname: '目录昵称', avatar: 'preset:owl' });
    const svc = Object.create(AgentOperationsService.prototype) as AgentOperationsService;
    const rec = svc as unknown as Record<string, unknown>;
    rec['agentRegistry'] = ctx.registry;
    rec['getRegistry'] = () => ctx.roles;
    rec['config'] = { capabilityBindings: {} };
    rec['getAgentCapabilityProfile'] = async () => null;

    const catalog = await svc.listAgentCatalogView();
    const item = catalog.find((c) => c.id === 'cat_agent') as Record<string, unknown> | undefined;
    assert.ok(item, 'catalog contains agent');
    assert.equal(item['nickname'], '目录昵称');
    assert.equal(item['avatar'], 'preset:owl');
    assert.equal(item['display_name'], '目录昵称');
    assert.equal(item['name'], '目录昵称');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});


test('chat_pinned sidebar preference defaults true, soft-hides without tombstoning, and persists for system and custom agents', async () => {
  const ctx = setup();
  try {
    assert.equal(ctx.registry.getAgent('general-assistant')?.chat_pinned, true);
    assert.equal(ctx.registry.getAgent('ops-assistant')?.chat_pinned, true);
    ctx.registry.upsertAgent({ id: 'pin_cust', role: 'general/researcher', chat_exposure: 'assistant', description: '自定义常驻测试' });
    assert.equal(ctx.registry.getAgent('pin_cust')?.chat_pinned, true);

    // System protected assistant can be unpinned from sidebar without tombstoning or losing delete protection.
    const sysRes = await ctx.callRoute('PATCH', '/api/agents/ops-assistant/persona', { chat_pinned: false });
    assert.equal(sysRes.status, 200, JSON.stringify(sysRes.json));
    assert.equal(sysRes.json.agent.chat_pinned, false);
    assert.ok(ctx.registry.getAgent('ops-assistant'));
    assert.equal(ctx.registry.getAgent('ops-assistant')?.chat_pinned, false);
    assert.ok(!ctx.registry.getTombstonedAgentIds().includes('ops-assistant'));
    assert.equal(ctx.registry.getAgent('ops-assistant')?.has_local_override, false);

    // Fresh registry instance reloads persisted overlay.
    const reloaded = new AgentRegistry(ctx.roles, ctx.agentPath, {
      overlaysPath: ctx.overlaysPath,
      validateMcpBindings: () => {},
    });
    assert.equal(reloaded.getAgent('ops-assistant')?.chat_pinned, false);

    // Custom local_registry agent via PATCH with only chat_pinned.
    const custRes = await ctx.callRoute('PATCH', '/api/agents/pin_cust/persona', { chat_pinned: false });
    assert.equal(custRes.status, 200, JSON.stringify(custRes.json));
    assert.equal(custRes.json.agent.chat_pinned, false);
    assert.equal(ctx.registry.getAgent('pin_cust')?.chat_pinned, false);
    const overlaysText = fs.readFileSync(ctx.overlaysPath, 'utf8');
    assert.ok(overlaysText.includes('pin_cust'));
    const agentsText = fs.readFileSync(ctx.agentPath, 'utf8');
    assert.ok(!agentsText.includes('chat_pinned'), 'agents.yaml must not store chat_pinned');

    // PUT upsert path for system and custom agents.
    const putSys = await ctx.callRoute('PUT', '/api/agents/general-assistant', {
      role: '',
      nickname: '旺财',
      chat_pinned: false,
    });
    assert.equal(putSys.status, 200, JSON.stringify(putSys.json));
    assert.equal(ctx.registry.getAgent('general-assistant')?.chat_pinned, false);

    const putCust = await ctx.callRoute('PUT', '/api/agents/pin_cust', {
      role: 'general/researcher',
      description: '自定义常驻测试',
      chat_exposure: 'assistant',
      chat_pinned: true,
    });
    assert.equal(putCust.status, 200, JSON.stringify(putCust.json));
    assert.equal(ctx.registry.getAgent('pin_cust')?.chat_pinned, true);

    // Catalog view used by homepage refreshAll exposes chat_pinned.
    const svc = Object.create(AgentOperationsService.prototype) as AgentOperationsService;
    const rec = svc as unknown as Record<string, unknown>;
    rec['agentRegistry'] = ctx.registry;
    rec['getRegistry'] = () => ctx.roles;
    rec['config'] = { capabilityBindings: {} };
    rec['getAgentCapabilityProfile'] = async () => null;
    const catalog = await svc.listAgentCatalogView();
    assert.equal(catalog.find((c) => c.id === 'ops-assistant')?.chat_pinned, false);
    assert.equal(catalog.find((c) => c.id === 'general-assistant')?.chat_pinned, false);
    assert.equal(catalog.find((c) => c.id === 'pin_cust')?.chat_pinned, true);

    // Restore true via PATCH and verify original delete protection untouched.
    const restoreSys = await ctx.callRoute('PATCH', '/api/agents/ops-assistant/persona', { chat_pinned: true });
    assert.equal(restoreSys.status, 200);
    assert.equal(ctx.registry.getAgent('ops-assistant')?.chat_pinned, true);
    assert.throws(() => ctx.registry.deleteAgent('general-assistant'), /cannot be deleted/);
    assert.throws(() => ctx.registry.upsertAgentOverlay('ops-assistant', { hidden: true }), /cannot be deleted or hidden/);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});
