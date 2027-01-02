import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import {
  getEffectiveDelegationConfig,
  resolveEffectiveAgentRuntime,
} from '../../dispatcher/core/agent-effective-config.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { RoleMcpToolBinding } from '../../dispatcher/core/types.js';

import { stringify as stringifyYaml } from 'yaml';

const PROJECT_ROOT = process.cwd();

function writeMcpHostRole(userRolesDir: string) {
  const dir = path.join(userRolesDir, 'custom', 'mcp_host');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '# MCP Host\n测试用 MCP 白名单宿主角色。\n');
  fs.writeFileSync(
    path.join(dir, 'role.yaml'),
    stringifyYaml({
      name: 'mcp_host',
      description: 'Role fixture with explicit MCP allowlist ceiling',
      enabled: true,
      adapter: 'generic_agent',
      capability: 'general_research',
      data_policy: 'cloud_allowed',
      soul: 'SOUL.md',
      skill_mode: 'explicit_only',
      skills: [],
      tools: ['read'],
      mcp_tools: [
        { server: 'ctx7', allow: ['*'] },
        { server: 'local-rag', allow: ['*'] },
      ],
      sandbox_profile: 'readonly_local_only',
      write_access: 'none',
      permission_tier: 'read',
    }),
  );
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-overlay-hierarchy-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userRolesDir = path.join(tmp, 'user-roles');
  writeMcpHostRole(userRolesDir);
  const freshRoles = () =>
    RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir });
  const agentPath = path.join(tmp, 'agents.yaml');
  const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
  const knownServers = new Set(['ctx7', 'local-rag']);
  const validateMcpBindings = (_subjectId: string, dataPolicy: 'local_only' | 'cloud_allowed', bindings: RoleMcpToolBinding[]) => {
    for (const b of bindings) {
      if (!knownServers.has(b.server)) throw new Error(`unknown MCP server ${b.server}`);
      if (dataPolicy === 'local_only' && b.server === 'ctx7') throw new Error(`data_policy_violation: ${b.server}`);
    }
  };
  const makeRegistry = (roles = freshRoles()) =>
    new AgentRegistry(roles, agentPath, { overlaysPath, validateMcpBindings });
  return { tmp, freshRoles, makeRegistry, agentPath, overlaysPath, validateMcpBindings };
}

test('custom subagent and assistant exposure and delegation defaults with independent MCP', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({ id: 'audit_sub', role: 'coding/scout', chat_exposure: 'subagent', description: '审计子 Agent' });
    registry.upsertAgent({ id: 'helper_a', role: 'general/researcher', chat_exposure: 'assistant' });
    const sub = registry.getAgent('audit_sub');
    assert.equal(sub?.chat_exposure, 'subagent');
    assert.deepEqual(getEffectiveDelegationConfig(sub!), { enabled: false });
    const asst = registry.getAgent('helper_a');
    assert.equal(asst?.chat_exposure, 'assistant');
    assert.deepEqual(getEffectiveDelegationConfig(asst!), { enabled: true });

    // P64: Independent custom subagent can directly bind a pool-registered MCP server when data_policy allows it
    registry.upsertAgent({
      id: 'audit_sub',
      role: 'coding/scout',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
    });
    const updatedSub = registry.getAgent('audit_sub');
    assert.equal(updatedSub?.mcp_tools?.[0]?.server, 'ctx7');
    assert.deepEqual(updatedSub?.mcp_tools?.[0]?.allow, ['*']);

    // Unregistered MCP server is still strictly rejected by the pool validator
    assert.throws(
      () => registry.upsertAgent({
        id: 'audit_sub',
        role: 'coding/scout',
        data_policy: 'cloud_allowed',
        mcp_tools: [{ server: 'evil-unregistered', allow: ['*'] }],
      }),
      /unknown MCP server/,
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('data_policy local_only blocks allow_egress MCP on save and survives registry reload', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    assert.throws(
      () =>
        registry.upsertAgent({
          id: 'mcp_local',
          role: 'custom/mcp_host',
          chat_exposure: 'assistant',
          mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
          data_policy: 'local_only',
        }),
      /data_policy|local_only/,
    );
    assert.throws(
      () =>
        registry.upsertAgent({
          id: 'mcp_net',
          role: 'general/researcher',
          chat_exposure: 'assistant',
          data_policy: 'local_only',
          network_scope: 'any',
        }),
      /data_policy/,
    );
    registry.upsertAgent({
      id: 'mcp_local',
      role: 'custom/mcp_host',
      chat_exposure: 'assistant',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
      data_policy: 'cloud_allowed',
    });
    const reloaded = ctx.makeRegistry(ctx.freshRoles());
    assert.equal(reloaded.getAgent('mcp_local')?.mcp_tools?.[0]?.server, 'ctx7');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('builtin subagent overlay edits persist, tombstone delete hides and restore-default recovers', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    const originalDesc = registry.getAgent('builtin:coding/scout')?.description ?? '';
    registry.upsertAgent({
      id: 'builtin:coding/scout',
      description: '侦察改',
      soul: '你是定制侦察兵',
      chat_exposure: 'assistant',
    });
    const edited = registry.getAgent('builtin:coding/scout');
    assert.equal(edited?.description, '侦察改');
    assert.equal(edited?.chat_exposure, 'subagent');
    assert.equal(edited?.has_local_override, true);
    assert.equal(registry.getEffectiveAgentDefinition('builtin:coding/scout')?.definition.soul, '你是定制侦察兵');

    const registry2 = ctx.makeRegistry(ctx.freshRoles());
    assert.equal(registry2.getAgent('builtin:coding/scout')?.description, '侦察改');

    const del = registry.deleteAgent('builtin:coding/scout');
    assert.deepEqual({ deleted: del.deleted, tombstoned: del.tombstoned }, { deleted: true, tombstoned: true });
    assert.equal(registry.getAgent('builtin:coding/scout'), undefined);
    assert.ok(!registry.listAgents().some((a) => a.id === 'builtin:coding/scout'));
    assert.ok(registry.getTombstonedAgentIds().includes('builtin:coding/scout'));

    const registry3 = ctx.makeRegistry(ctx.freshRoles());
    assert.equal(registry3.getAgent('builtin:coding/scout'), undefined);
    assert.ok(registry3.getTombstonedAgentIds().includes('builtin:coding/scout'));

    registry.resetAgentOverride('builtin:coding/scout');
    const restored = registry.getAgent('builtin:coding/scout');
    assert.equal(restored?.description, originalDesc);
    assert.equal(restored?.has_local_override, false);
    assert.deepEqual(registry.getTombstonedAgentIds(), []);

    const unknownDel = registry.deleteAgent('builtin:no/such');
    assert.equal(unknownDel.deleted, false);
    assert.deepEqual(registry.getTombstonedAgentIds(), []);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('general-assistant is configurable (including direct MCP binding), clearable and protected from deletion', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    // P64: general-assistant can bind a registered local MCP directly without mutating general/researcher role.yaml
    registry.upsertAgent({
      id: 'general-assistant',
      mcp_tools: [{ server: 'local-rag', allow: ['*'] }],
    });
    assert.deepEqual(registry.getAgent('general-assistant')?.mcp_tools, [{ server: 'local-rag', allow: ['*'] }]);
    // But local_only still blocks egress MCP (ctx7) until data_policy is cloud_allowed
    assert.throws(
      () => registry.upsertAgent({
        id: 'general-assistant',
        data_policy: 'local_only',
        mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
      }),
      /data_policy_violation/,
    );
    registry.upsertAgent({
      id: 'general-assistant',
      soul: '总是用三字回复',
    });
    const ga = registry.getAgent('general-assistant');
    assert.equal(ga?.soul, '总是用三字回复');
    assert.equal(ga?.chat_exposure, 'assistant');
    assert.throws(
      () => registry.deleteAgent('general-assistant'),
      (err: unknown) => (err as { code?: string }).code === 'builtin_general_assistant_protected',
    );
    registry.upsertAgent({ id: 'general-assistant', soul: '' });
    assert.equal(registry.getEffectiveAgentDefinition('general-assistant')?.definition.soul, undefined);
    registry.resetAgentOverride('general-assistant');
    const afterReset = registry.getAgent('general-assistant');
    assert.equal(afterReset?.soul, undefined);
    assert.equal(afterReset?.mcp_tools, undefined);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('resolveSkillsIndependent grants skill tools and runtime helper clears assistant pre_pipeline/result_schema', () => {
  const ctx = setup();
  try {
    const roles = ctx.freshRoles();
    const role = roles.get('general/researcher');
    assert.ok(role);
    const skills = roles.listSkills();
    assert.ok(skills.length > 0);
    const skill = skills[0]!;
    const resolved = roles.resolveSkillsIndependent(['read'], [skill.id]);
    assert.ok(resolved.skills.some((s) => s.id === skill.id));
    assert.ok(resolved.grantedTools.includes('read'));
    for (const t of skill.required_tools) assert.ok(resolved.grantedTools.includes(t));

    const independent = resolveEffectiveAgentRuntime({
      role: role!,
      agent: { soul: '独立人格' },
      chatExposure: 'assistant',
      independent: true,
      subjectId: 'general-assistant',
      roleRegistry: roles,
    });
    assert.equal(independent.soulContent, '独立人格');
    assert.deepEqual(independent.prePipeline, []);
    assert.equal(independent.resultSchema, undefined);

    const implicit = resolveEffectiveAgentRuntime({
      role: role!,
      agent: {},
      chatExposure: 'subagent',
      independent: false,
      subjectId: 'builtin:general/researcher',
      roleRegistry: roles,
    });
    assert.deepEqual(implicit.prePipeline, role!.pre_pipeline);
    assert.equal(implicit.soulContent, role!.soulContent);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('reload tolerates overlays or local MCP bindings rejected by later pool policy changes without crashing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-overlay-resilient-'));
  try {
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    writeMcpHostRole(path.join(tmp, 'ur'));
    const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'ur') });
    const agentPath = path.join(tmp, 'agents.yaml');
    const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
    const allowAll = () => {};
    fs.writeFileSync(
      overlaysPath,
      stringifyYaml({
        version: 1,
        overlays: {
          'builtin:coding/scout': { description: '临时定制', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] },
        },
      }),
      'utf8',
    );
    const r1 = new AgentRegistry(roles, agentPath, { overlaysPath, validateMcpBindings: allowAll });
    assert.equal(r1.getAgent('builtin:coding/scout')?.description, '临时定制');
    r1.upsertAgent({
      id: 'local_cloud_mcp',
      role: 'custom/mcp_host',
      chat_exposure: 'assistant',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
    });

    // Simulate MCP server later changed to allow_egress (pool validator now rejects)
    const rejectCtx7 = () => { throw new Error('data_policy_violation: ctx7 later marked allow_egress'); };
    const r2 = new AgentRegistry(roles, agentPath, { overlaysPath, validateMcpBindings: rejectCtx7 });
    assert.ok(r2.getAgent('builtin:coding/scout'), 'builtin subagent still loads after overlay fallback');
    assert.equal(r2.getAgent('builtin:coding/scout')?.description !== '临时定制', true, 'bad overlay skipped on reload');
    assert.ok(r2.getAgent('local_cloud_mcp'), 'local agent survives reload');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reload skips local agents referencing deleted/missing roles without throwing and keeps other agents', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-orphan-role-'));
  try {
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const userRolesDir = path.join(tmp, 'ur');
    const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir });
    const agentPath = path.join(tmp, 'agents.yaml');
    const r1 = new AgentRegistry(roles, agentPath, { overlaysPath: path.join(tmp, 'ov.yaml') });
    r1.upsertAgent({ id: 'orphan_agent', role: 'coding/scout' });
    r1.upsertAgent({ id: 'healthy_agent', role: 'general/researcher' });

    // Simulate role deleted out-of-band (manual dir removal or stale catalog) -> RoleRegistry without coding/scout
    const regWithout = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, {
      userRolesDir: path.join(tmp, 'ur2'),
    });
    // Build a RoleRegistry missing coding/scout via tombstone override file in ur3
    const ur3 = path.join(tmp, 'ur3');
    fs.mkdirSync(ur3, { recursive: true });
    fs.writeFileSync(path.join(ur3, 'overrides.yaml'), 'roles:\n  coding/scout:\n    enabled: false\n    deleted: true\n');
    const rolesMissing = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: ur3 });
    assert.equal(rolesMissing.get('coding/scout'), undefined);

    assert.doesNotThrow(() => r1.reload(rolesMissing));
    assert.equal(r1.getAgent('orphan_agent'), undefined);
    assert.ok(r1.getAgent('healthy_agent'));
    assert.ok(regWithout.get('coding/scout'));
    r1.upsertAgent({ id: 'another_new', role: 'general/researcher' });
    const rawDisk = fs.readFileSync(agentPath, 'utf8');
    assert.ok(rawDisk.includes('orphan_agent'), 'skipped orphan agent must remain persisted on disk');
    r1.reload(roles);
    assert.ok(r1.getAgent('orphan_agent'), 'orphan agent returns when role restored');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildPreQueueEffectiveRole tightens data_policy for worker routing while preserving allowed_workers', async () => {
  const { buildPreQueueEffectiveRole } = await import('../../dispatcher/core/agent-effective-config.js');
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ur-pq-')) });
  const role = roles.get('general/researcher');
  assert.ok(role);
  const cloudRole = { ...role!, data_policy: 'cloud_allowed' as const, allowed_workers: ['generic_agent'] };
  const localAgent = { source: 'local_registry', chat_exposure: 'assistant', data_policy: 'local_only' };
  const eff = buildPreQueueEffectiveRole(cloudRole, localAgent as never, roles);
  assert.equal(eff.data_policy, 'local_only');
  assert.deepEqual(eff.allowed_workers, ['generic_agent']);
});

test('system overlay clears preferred_worker via empty string or null without zod regex rejection', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgentOverlay('builtin:coding/scout', { preferred_worker: 'generic_agent' });
    assert.equal(registry.getAgent('builtin:coding/scout')?.preferred_worker, 'generic_agent');
    assert.doesNotThrow(() => registry.upsertAgent({ id: 'builtin:coding/scout', role: '', preferred_worker: '', soul: 'X' }));
    assert.equal(registry.getAgent('builtin:coding/scout')?.preferred_worker, undefined);
    assert.equal(registry.getAgent('builtin:coding/scout')?.soul, 'X');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});
