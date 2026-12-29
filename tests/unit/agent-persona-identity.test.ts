import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

const PROJECT_ROOT = process.cwd();

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-persona-identity-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userRolesDir = path.join(tmp, 'user-roles');
  const agentPath = path.join(tmp, 'agents.yaml');
  const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
  const freshRoles = () =>
    RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir });
  const makeRegistry = () => new AgentRegistry(freshRoles(), agentPath, { overlaysPath });
  return { tmp, makeRegistry, agentPath, overlaysPath };
}

test('local_registry identity update never touches release YAML, rollout, or owner', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({
      id: 'my_helper',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      soul: '自定义 Soul',
      description: '职责简介',
      version: '1.0.0',
    });
    registry.registerAgentVersion('my_helper', {
      id: 'my_helper',
      version: '1.1.0',
      owner: 'local',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      description: '职责简介',
      soul: '自定义 Soul',
    });
    registry.setAgentRolloutPolicy('my_helper', {
      strategy: 'percentage',
      candidate_version: '1.1.0',
      percentage: 25,
    });

    const beforeYaml = fs.readFileSync(ctx.agentPath, 'utf8');
    const updated = registry.updateAgentIdentity('my_helper', { nickname: '小 K', avatar: 'preset:fox' });
    assert.equal(updated.nickname, '小 K');
    assert.equal(updated.avatar, 'preset:fox');
    assert.equal(updated.display_name, '小 K');
    assert.equal(updated.name, '小 K');
    assert.equal(updated.soul, '自定义 Soul');
    assert.equal(updated.has_local_override, false);
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), beforeYaml, 'identity change must not rewrite agents.yaml');

    const reloaded = ctx.makeRegistry().getAgent('my_helper');
    assert.equal(reloaded?.nickname, '小 K');
    assert.equal(reloaded?.avatar, 'preset:fox');
    assert.equal(reloaded?.display_name, '小 K');

    const cleared = ctx.makeRegistry().updateAgentIdentity('my_helper', { nickname: null, avatar: null });
    assert.equal(cleared.nickname, undefined);
    assert.equal(cleared.avatar, undefined);
    assert.equal(cleared.display_name, '职责简介');
    assert.equal(cleared.name, '职责简介');
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), beforeYaml);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('builtin subagent nickname overlay does not flip has_local_override or chat_exposure', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    const updated = registry.updateAgentIdentity('builtin:coding/scout', { nickname: '侦察喵' });
    assert.equal(updated.has_local_override, false);
    assert.equal(updated.nickname, '侦察喵');
    assert.equal(updated.display_name, '侦察喵');
    assert.equal(updated.chat_exposure, 'subagent');
    assert.ok(!fs.existsSync(ctx.agentPath), 'identity-only write must not create agents.yaml');
    assert.equal(ctx.makeRegistry().getAgent('builtin:coding/scout')?.display_name, '侦察喵');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('upsertAgent with tools and nickname persists explicit empty tools and separate identity', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({
      id: 'tools_agent',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      tools: [],
    });
    assert.deepEqual(registry.getAgent('tools_agent')?.tools, []);

    const beforeYaml = fs.readFileSync(ctx.agentPath, 'utf8');
    registry.upsertAgent({ id: 'tools_agent', nickname: '工具人' });
    const after = registry.getAgent('tools_agent');
    assert.deepEqual(after?.tools, []);
    assert.equal(after?.nickname, '工具人');
    assert.equal(after?.display_name, '工具人');
    assert.equal(fs.readFileSync(ctx.agentPath, 'utf8'), beforeYaml);
    assert.deepEqual(ctx.makeRegistry().getAgent('tools_agent')?.tools, []);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('local overlay rejects runtime keys, hidden tombstone, and unknown agent identity writes', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({ id: 'my_helper', role: 'general/researcher', chat_exposure: 'assistant' });
    assert.throws(
      () => registry.upsertAgentOverlay('my_helper', { soul: 'x' } as never),
      /overlay only supports nickname and avatar|identity/i,
    );
    assert.throws(
      () => registry.upsertAgentOverlay('my_helper', { hidden: true } as never),
      /overlay only supports nickname and avatar|identity|hidden/i,
    );
    assert.throws(() => registry.updateAgentIdentity('does_not_exist', { nickname: 'x' }), /not found/i);
    assert.throws(
      () => registry.updateAgentIdentity('my_helper', { avatar: '<svg onload=1>' }),
      /Invalid agent avatar/,
    );
    assert.throws(
      () => registry.updateAgentIdentity('my_helper', { nickname: 'x'.repeat(40) }),
      /Invalid agent nickname/,
    );
    // Raw YAML overlays file for a local agent containing runtime keys never flips local behavior
    fs.writeFileSync(
      ctx.overlaysPath,
      stringifyYaml({ version: 1, overlays: { my_helper: { nickname: '合法昵称', soul: '不应生效的 soul' } } }),
      'utf8',
    );
    const r2 = ctx.makeRegistry();
    const entry = r2.getAgent('my_helper');
    assert.equal(entry?.nickname, '合法昵称');
    assert.notEqual(entry?.soul, '不应生效的 soul');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});
