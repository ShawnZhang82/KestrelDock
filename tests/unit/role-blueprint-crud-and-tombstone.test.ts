import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleManager } from '../../dispatcher/core/role-manager.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleRolesWorkersRoutes } from '../../dispatcher/web/routes/roles-workers.js';
import { parse as parseYaml } from 'yaml';

const PROJECT_ROOT = process.cwd();

async function routeCtx(method: string, pathname: string, body?: unknown) {
  const payload = { status: 0, text: '' };
  const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() { /* noop */ },
    end(chunk?: string) { if (chunk) payload.text += String(chunk); },
  } as unknown as ServerResponse;
  return { req, res, payload, url: new URL(`http://localhost${pathname}`), method, pathname, apiPrincipal: null };
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-role-crud-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const cfg = { ...base, paths: { ...base.paths, userRolesDir: path.join(tmp, 'user-roles') } };
  const mgr = new RoleManager(cfg);
  const initialReg = mgr.loadRegistry();
  const agentRegistry = new AgentRegistry(initialReg, path.join(tmp, 'agents.yaml'), {
    overlaysPath: path.join(tmp, 'agent-overlays.yaml'),
  });
  const fake: Record<string, unknown> = {
    config: { capabilityBindings: {} },
    roleManager: mgr,
    registry: initialReg,
    mcpPool: { assertRoleBindingsAllowed() { /* allow */ } },
    workerRegistry: { assertRoleWorkerAllowed() { /* allow */ } },
    reloadRegistry() {
      fake.registry = mgr.loadRegistry();
      agentRegistry.reload(fake.registry as never);
      return fake.registry;
    },
    listAgents: () => agentRegistry.listAgents(),
  };
  return {
    tmp,
    mgr,
    agentRegistry,
    fake,
    async call(method: string, pathname: string, body?: unknown) {
      const rc = await routeCtx(method, pathname, body);
      const ctx = { ...rc, dispatcher: fake } as unknown as WebRouteContext;
      const handled = await handleRolesWorkersRoutes(ctx);
      return { handled, status: rc.payload.status, body: rc.payload.text ? JSON.parse(rc.payload.text) : null };
    },
    cleanup() {
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('saveRole persists SOUL override and allow_nested_subagents without hardcoding false', async () => {
  const ctx = setup();
  try {
    await ctx.mgr.saveRole({
      group: 'coding',
      name: 'scout',
      adapter: 'generic_agent',
      capability: 'code_search',
      soulContent: 'CUSTOM BLUEPRINT SOUL',
      allow_nested_subagents: true,
      tools: ['read', 'grep'],
    });
    const role = ctx.mgr.loadRegistry().get('coding/scout');
    assert.equal(role?.soulContent, 'CUSTOM BLUEPRINT SOUL');
    assert.equal(role?.allow_nested_subagents, true);
  } finally {
    ctx.cleanup();
  }
});

test('built-in role tombstone delete persists and restore-default recovers factory role', async () => {
  const ctx = setup();
  try {
    const originalSoul = ctx.mgr.loadRegistry().get('coding/scout')?.soulContent ?? '';
    assert.ok(originalSoul.length > 0);
    const del = await ctx.mgr.deleteOrRevertRole('coding', 'scout');
    assert.equal(del.tombstoned, true);
    const regAfter = ctx.mgr.loadRegistry();
    assert.equal(regAfter.get('coding/scout'), undefined);
    const ov = parseYaml(fs.readFileSync(path.join(ctx.mgr.userRolesDir, 'overrides.yaml'), 'utf8'));
    assert.equal(ov.roles['coding/scout'].deleted, true);
    assert.ok((await ctx.mgr.getTombstonedOverrides()).roles.includes('coding/scout'));

    await ctx.mgr.restoreDefaultRole('coding', 'scout');
    const restored = ctx.mgr.loadRegistry().get('coding/scout');
    assert.ok(restored);
    assert.equal(restored?.soulContent, originalSoul);
    assert.deepEqual((await ctx.mgr.getTombstonedOverrides()).roles, []);
  } finally {
    ctx.cleanup();
  }
});

test('role DELETE route guards referenced roles with 409 and supports restore via routes and GET /api/groups', async () => {
  const ctx = setup();
  try {
    ctx.agentRegistry.upsertAgent({ id: 'ref_scout_agent', role: 'coding/scout', chat_exposure: 'subagent' });
    const blocked = await ctx.call('DELETE', '/api/roles/coding/scout');
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'role_in_use');
    assert.ok(blocked.body.error.references.includes('ref_scout_agent'));
    assert.ok(ctx.mgr.loadRegistry().get('coding/scout'));

    ctx.agentRegistry.deleteAgent('ref_scout_agent');
    const del = await ctx.call('DELETE', '/api/roles/coding/scout');
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.tombstoned, true);

    const groups1 = await ctx.call('GET', '/api/groups');
    assert.ok(groups1.body.tombstoned_role_ids.includes('coding/scout'));
    for (const g of groups1.body.groups) {
      assert.ok(!g.roles.some((r: { id: string }) => r.id === 'coding/scout'));
    }

    const restore = await ctx.call('POST', '/api/roles/coding/scout/restore-default', {});
    assert.equal(restore.status, 200, JSON.stringify(restore.body));
    const groups2 = await ctx.call('GET', '/api/groups');
    const coding = groups2.body.groups.find((g: { id: string }) => g.id === 'coding');
    const scout = coding.roles.find((r: { id: string }) => r.id === 'coding/scout');
    assert.ok(scout);
    assert.equal('allow_nested_subagents' in scout, true);
  } finally {
    ctx.cleanup();
  }
});

test('built-in group tombstone hides member roles and restore recovers them; non-empty user group delete blocked', async () => {
  const ctx = setup();
  try {
    const countBefore = ctx.mgr.loadRegistry().listAll({ group: 'copywriting' }).length;
    assert.ok(countBefore > 0);
    const del = await ctx.call('DELETE', '/api/groups/copywriting');
    assert.equal(del.status, 200);
    assert.equal(ctx.mgr.loadRegistry().getGroup('copywriting'), undefined);
    assert.equal(ctx.mgr.loadRegistry().listAll({ group: 'copywriting' }).length, 0);

    const restore = await ctx.call('POST', '/api/groups/copywriting/restore-default', {});
    assert.equal(restore.status, 200);
    assert.equal(ctx.mgr.loadRegistry().listAll({ group: 'copywriting' }).length, countBefore);

    await ctx.mgr.createGroup({ id: 'user_grp_test', title: '测试用户组' });
    await ctx.mgr.saveRole({
      group: 'user_grp_test',
      name: 'r1',
      adapter: 'generic_agent',
      capability: null,
      soulContent: 'Soul',
    });
    await assert.rejects(
      () => ctx.mgr.deleteGroup('user_grp_test'),
      (err: unknown) => (err as { code?: string }).code === 'group_not_empty',
    );
    await ctx.mgr.deleteOrRevertRole('user_grp_test', 'r1');
    await ctx.mgr.deleteGroup('user_grp_test');
    assert.equal(ctx.mgr.loadRegistry().getGroup('user_grp_test'), undefined);
  } finally {
    ctx.cleanup();
  }
});

test('group DELETE route blocks tombstoning group whose member role is referenced by local agent (409 role_in_use)', async () => {
  const ctx = setup();
  try {
    ctx.agentRegistry.upsertAgent({ id: 'member_ref_agent', role: 'coding/scout', chat_exposure: 'assistant' });
    const res = await ctx.call('DELETE', '/api/groups/coding');
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.code, 'role_in_use');
    assert.ok(res.body.error.references.includes('member_ref_agent'));
    assert.ok(ctx.mgr.loadRegistry().getGroup('coding'), 'group not tombstoned when referenced');
    assert.ok(ctx.mgr.loadRegistry().get('coding/scout'), 'member role still present');
    assert.ok(ctx.agentRegistry.getAgent('member_ref_agent'), 'referencing local agent still loads');
  } finally {
    ctx.cleanup();
  }
});
