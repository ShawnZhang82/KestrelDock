import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { buildAgentProfileOverlayText } from '../../dispatcher/core/agent-registry.js';
import { resolveEffectiveAgentRuntime } from '../../dispatcher/core/agent-effective-config.js';
import {
  buildEphemeralAgentEntry,
  detectReviewVerificationIntent,
  isSubagentInstanceId,
  shouldAutoExecuteUnderPolicy,
  validateRuntimeSubagentSpec,
} from '../../dispatcher/core/subagent-instance.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });

async function makeEnv(t: test.TestContext) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-subagent-inst-'));
  const roles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
    userSkillsDir: path.join(dir, 'user-skills'),
  });
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const agentRegistry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'));
  agentRegistry.setEphemeralAgentResolver((id) => {
    const rec = store.getSubagentInstance(id);
    return rec ? buildEphemeralAgentEntry({ instance: rec, roleRegistry: roles }) : undefined;
  });
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return { roles, store, agentRegistry };
}

test('validateRuntimeSubagentSpec enforces role, data_policy, worker allowlist, mcp subset and model pair', async (t) => {
  const { roles } = await makeEnv(t);

  const ok = validateRuntimeSubagentSpec({
    spec: { role: 'coding/scout', persona_overlay: 'Only check auth callers', focus_bias: ['security'], skills: [] },
    roleRegistry: roles,
    parentDataPolicy: 'local_only',
  });
  assert.equal(ok.role.id, 'coding/scout');
  assert.equal(ok.dataPolicy, 'local_only');

  const expectCode = (spec: Record<string, unknown>, code: string, parentDp: 'local_only' | 'cloud_allowed' = 'local_only') => {
    assert.throws(
      () => validateRuntimeSubagentSpec({ spec, roleRegistry: roles, parentDataPolicy: parentDp }),
      (err: unknown) => err instanceof PolicyViolationError && (err.code === code || code === 'invalid_subagent_spec'),
      `expected PolicyViolationError code ${code} for ${JSON.stringify(spec)}`,
    );
  };

  expectCode({ role: 'nonexistent/role_x' }, 'subagent_role_unavailable');
  expectCode({ role: 'coding/scout', data_policy: 'cloud_allowed' }, 'delegation_policy_denied', 'local_only');
  expectCode({ role: 'coding/scout', preferred_worker: 'claude_code' }, 'subagent_worker_not_allowed');
  expectCode({ role: 'coding/scout', preferred_worker: 'builtin:generic_agent' }, 'subagent_worker_not_allowed');
  expectCode({ role: 'coding/scout', mcp_tools: [{ server: 'duckduckgo', allow: ['search'] }] }, 'invalid_subagent_spec');
  expectCode({ role: 'coding/scout', model_backend: 'omlx_local' }, 'invalid_subagent_spec');
  expectCode({ role: 'coding/scout', soul: 'replace baseline soul' } as Record<string, unknown>, 'invalid_subagent_spec');
  expectCode({ role: 'coding/scout', unknown_field: 1 }, 'invalid_subagent_spec');
});

test('ephemeral instance resolves via AgentRegistry.getAgent without listAgents pollution or L1 soul override', async (t) => {
  const { roles, store, agentRegistry } = await makeEnv(t);
  const scoutRole = roles.requireEnabled('coding/scout');

  const inst = store.createSubagentInstance({
    instanceId: 'sa_ephemeral_test1',
    threadId: 'chat_inst_1',
    originRunId: 'run_origin_1',
    baseRole: 'coding/scout',
    label: '安全调用面核查',
    spec: { role: 'coding/scout', label: '安全调用面核查', persona_overlay: 'Only inspect authentication callers.', focus_bias: ['auth'], model_tier: 'fast' },
  });

  assert.equal(isSubagentInstanceId(inst.instanceId), true);
  const entry = agentRegistry.getAgent(inst.instanceId);
  assert.ok(entry, 'ephemeral instance must resolve through getAgent');
  assert.equal(entry.source, 'ephemeral_instance');
  assert.equal(entry.chat_exposure, 'subagent');
  assert.equal(entry.soul, undefined);
  assert.equal(entry.effective_enabled, true);
  assert.equal(entry.persona_overlay, 'Only inspect authentication callers.');
  assert.equal(agentRegistry.getAgentVersion(inst.instanceId, '1.0.0')?.id, inst.instanceId);
  assert.equal(agentRegistry.getAgentVersion(inst.instanceId, '2.0.0'), undefined);
  assert.equal(agentRegistry.listAgents().some((e) => e.id === inst.instanceId), false);

  const eff = resolveEffectiveAgentRuntime({
    role: scoutRole,
    agent: entry,
    chatExposure: 'subagent',
    independent: false,
    subjectId: entry.id,
    roleRegistry: roles,
  });
  assert.equal(eff.soulContent, scoutRole.soulContent, 'L1 soul must stay identical to Role baseline');
  assert.deepEqual(eff.tools, scoutRole.tools);
  const overlayText = buildAgentProfileOverlayText(entry, []);
  assert.ok(overlayText.includes('Only inspect authentication callers.'));

  store.archiveSubagentInstance(inst.instanceId);
  assert.equal(agentRegistry.getAgent(inst.instanceId), undefined);

  store.deleteSubagentInstancesByThread('chat_inst_1');
  assert.equal(store.getSubagentInstance(inst.instanceId), null);
});

test('disabled base role disables ephemeral instance effective_enabled', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-subagent-disabled-'));
  const baseRoles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
  });
  const scout = baseRoles.requireEnabled('coding/scout');
  const roles = new RoleRegistry(
    new Map([[scout.id, { ...scout, enabled: false, groupEnabled: true }]]),
    new Map(),
    'test-disabled',
  );
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const rec = store.createSubagentInstance({
    instanceId: 'sa_disabled_role',
    threadId: 't',
    baseRole: scout.id,
    label: 'x',
    spec: { role: scout.id },
  });
  const entry = buildEphemeralAgentEntry({ instance: rec, roleRegistry: roles });
  assert.ok(entry);
  assert.equal(entry.role_enabled, false);
  assert.equal(entry.effective_enabled, false);
});

test('subagent policy gate and review intent classifier behave deterministically', () => {
  const roRole = { write_access: 'none' } as never;
  const rwRole = { write_access: 'workspace_direct' } as never;
  const base = { role: roRole, dataPolicy: 'local_only' as const, preferredWorker: 'builtin:generic_agent' };

  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'auto_all', role: rwRole, dataPolicy: 'cloud_allowed' }), true);
  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'always_ask', ...base }), false);
  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'auto_review', ...base }), true);
  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'auto_review', ...base, dataPolicy: 'cloud_allowed' }), false);
  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'auto_review', ...base, preferredWorker: 'claude_code' }), false);
  assert.equal(shouldAutoExecuteUnderPolicy({ policy: 'auto_review', role: rwRole, dataPolicy: 'local_only', preferredWorker: 'builtin:generic_agent' }), false);

  assert.equal(detectReviewVerificationIntent('请帮我做代码审查，重点看安全问题'), true);
  assert.equal(detectReviewVerificationIntent('麻烦做一次方案校验，看看有没有遗漏'), true);
  assert.equal(detectReviewVerificationIntent('Please review my changes in this branch'), true);
  assert.equal(detectReviewVerificationIntent('Please review this plan for edge cases'), true);
  assert.equal(detectReviewVerificationIntent('你好，今天天气如何'), false);
});

test('subagent_policy roundtrips via upsertAgent for custom agents and general-assistant overlays', async (t) => {
  const { agentRegistry } = await makeEnv(t);
  const custom = agentRegistry.upsertAgent({
    id: 'policy_agent',
    role: 'coding/scout',
    chat_exposure: 'subagent',
    subagent_policy: 'always_ask',
  });
  assert.equal(custom.subagent_policy, 'always_ask');
  const cleared = agentRegistry.upsertAgent({ id: 'policy_agent', subagent_policy: null });
  assert.equal(cleared.subagent_policy, undefined);

  const ga = agentRegistry.upsertAgent({ id: 'general-assistant', subagent_policy: 'auto_all' });
  assert.equal(ga.subagent_policy, 'auto_all');
  assert.equal(agentRegistry.getAgent('general-assistant')?.subagent_policy, 'auto_all');
});
