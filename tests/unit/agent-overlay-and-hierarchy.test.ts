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

const PROJECT_ROOT = process.cwd();

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-overlay-hierarchy-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userRolesDir = path.join(tmp, 'user-roles');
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

    registry.upsertAgent({
      id: 'audit_sub',
      role: 'coding/scout',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
    });
    const updatedSub = registry.getAgent('audit_sub');
    assert.equal(updatedSub?.mcp_tools?.[0]?.server, 'ctx7');
    assert.deepEqual(updatedSub?.mcp_tools?.[0]?.allow, ['*']);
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
          role: 'general/researcher',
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
      role: 'general/researcher',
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

test('general-assistant is configurable, clearable and protected from deletion', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({
      id: 'general-assistant',
      soul: '总是用三字回复',
      mcp_tools: [{ server: 'local-rag', allow: ['*'] }],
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
    const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'ur') });
    const agentPath = path.join(tmp, 'agents.yaml');
    const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
    const allowAll = () => {};
    const r1 = new AgentRegistry(roles, agentPath, { overlaysPath, validateMcpBindings: allowAll });
    r1.upsertAgentOverlay('builtin:coding/scout', { description: '临时定制', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] });
    r1.upsertAgent({
      id: 'local_cloud_mcp',
      role: 'general/researcher',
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
