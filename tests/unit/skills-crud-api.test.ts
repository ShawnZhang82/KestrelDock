import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { parseSkillMarkdown } from '../../dispatcher/core/skills.js';
import { RoleManager } from '../../dispatcher/core/role-manager.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleRolesWorkersRoutes } from '../../dispatcher/web/routes/roles-workers.js';

const PROJECT_ROOT = process.cwd();

function makeCtx(method: string, pathname: string, body: unknown, dispatcher: unknown) {
  const payload = { status: 0, text: '' };
  const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() { /* noop */ },
    end(chunk?: string) { if (chunk) payload.text += String(chunk); },
  } as unknown as ServerResponse;
  return {
    ctx: { req, res, method, url: new URL(`http://localhost${pathname}`), pathname, apiPrincipal: null, dispatcher } as unknown as WebRouteContext,
    payload,
  };
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-skill-crud-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userSkillsDir = path.join(tmp, 'user-skills');
  const cfg = {
    ...base,
    paths: {
      ...base.paths,
      userRolesDir: path.join(tmp, 'user-roles'),
      userSkillsDir,
    },
  };
  const mgr = new RoleManager(cfg);
  let agents: Array<{ id: string; skills?: string[] }> = [];
  let reloads = 0;
  const fake = {
    roleManager: mgr,
    reloadRegistry() {
      reloads++;
      return mgr.loadRegistry();
    },
    listAgents: () => agents,
  };
  return {
    tmp,
    userSkillsDir,
    mgr,
    fake,
    setAgents(v: Array<{ id: string; skills?: string[] }>) { agents = v; },
    reloadCount: () => reloads,
    async call(method: string, pathname: string, body: unknown = {}) {
      const { ctx, payload } = makeCtx(method, pathname, body, fake);
      await handleRolesWorkersRoutes(ctx);
      return { status: payload.status, body: payload.text ? JSON.parse(payload.text) : null, raw: payload.text };
    },
    cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

test('PUT creates valid user skill visible after reload', async () => {
  const ctx = setup();
  try {
    const r = await ctx.call('PUT', '/api/skills/office/custom_test_skill', {
      description: '测试技能',
      body: '# 规则\n按步骤执行。',
      required_tools: ['read'],
      tags: ['test'],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const file = path.join(ctx.userSkillsDir, 'office', 'custom_test_skill', 'SKILL.md');
    assert.ok(fs.existsSync(file));
    const parsed = parseSkillMarkdown(fs.readFileSync(file, 'utf8'), {
      requireFrontmatter: true,
      expectedId: 'office/custom_test_skill',
      sourceLabel: 'office/custom_test_skill',
    });
    assert.ok(parsed.body.includes('# 规则'));
    assert.ok(!parsed.body.includes('---'));
    const inCatalog = ctx.mgr.listSkills().find((s) => s.id === 'office/custom_test_skill');
    assert.equal(inCatalog?.source, 'user_shared');
    assert.deepEqual(inCatalog?.required_tools, ['read']);
  } finally {
    ctx.cleanup();
  }
});

test('PUT rejects empty body, >16KiB content and invalid traversal identifiers', async () => {
  const ctx = setup();
  try {
    assert.equal((await ctx.call('PUT', '/api/skills/office/bad1', { description: 'd', body: '' })).status, 400);
    assert.equal(
      (await ctx.call('PUT', '/api/skills/office/bad2', { description: 'd', body: 'x'.repeat(17 * 1024) })).status,
      400,
    );
    assert.equal(
      (await ctx.call('PUT', '/api/skills/%2E%2E/evil', { description: 'd', body: 'hello' })).status,
      400,
    );
    assert.equal(
      (await ctx.call('PUT', '/api/skills/BadDomain/evil', { description: 'd', body: 'hello' })).status,
      400,
    );
    assert.ok(!fs.existsSync(path.join(ctx.tmp, 'evil')));
  } finally {
    ctx.cleanup();
  }
});

test('user skill overrides built-in and DELETE reverts to built-in; pure built-in delete returns 404', async () => {
  const ctx = setup();
  try {
    const builtin = ctx.mgr.listSkills().find((s) => s.source === 'builtin_shared');
    assert.ok(builtin);
    const [domain, name] = builtin.id.split('/');
    const put = await ctx.call('PUT', `/api/skills/${domain}/${name}`, {
      description: '覆盖内置描述',
      body: '# User override body',
    });
    assert.equal(put.status, 200);
    const get1 = await ctx.call('GET', `/api/skills/${domain}/${name}`);
    assert.equal(get1.body.skill.source, 'user_shared');
    assert.ok(get1.body.skill.content.includes('User override body'));

    const del = await ctx.call('DELETE', `/api/skills/${domain}/${name}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.reverted_to_builtin, true);
    const get2 = await ctx.call('GET', `/api/skills/${domain}/${name}`);
    assert.equal(get2.body.skill.source, 'builtin_shared');

    const delPure = await ctx.call('DELETE', `/api/skills/${domain}/${name}`);
    assert.equal(delPure.status, 404);
    assert.equal(delPure.body.error.code, 'user_skill_not_found');
    assert.equal(ctx.mgr.listSkills().some((s) => s.id === builtin.id), true);
  } finally {
    ctx.cleanup();
  }
});

test('referenced pure user skill DELETE returns 409 until references removed', async () => {
  const ctx = setup();
  try {
    await ctx.call('PUT', '/api/skills/custom/used_skill', { description: '被引用', body: '内容' });
    ctx.setAgents([{ id: 'agent_ref', skills: ['custom/used_skill'] }]);
    const r1 = await ctx.call('DELETE', '/api/skills/custom/used_skill');
    assert.equal(r1.status, 409);
    assert.equal(r1.body.error.code, 'skill_in_use');
    assert.ok(fs.existsSync(path.join(ctx.userSkillsDir, 'custom', 'used_skill', 'SKILL.md')));

    ctx.setAgents([]);
    const r2 = await ctx.call('DELETE', '/api/skills/custom/used_skill');
    assert.equal(r2.status, 200);
    assert.ok(!fs.existsSync(path.join(ctx.userSkillsDir, 'custom', 'used_skill', 'SKILL.md')));
  } finally {
    ctx.cleanup();
  }
});
