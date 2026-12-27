import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { AgentDefinitionSchema, AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      throw new Error(`Unexpected runtime import in pure module: ${id}`);
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('listAgentVersions exposes owner and deprecation_note and rollout policy lookup works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p3-vermeta-'));
  try {
    const base = loadConfig({ projectRoot: process.cwd() });
    const roles = RoleRegistry.load(process.cwd(), base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'user-roles') });
    const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), { overlaysPath: path.join(tmp, 'agent-overlays.yaml') });
    registry.upsertAgent({ id: 'ver_meta_a', role: 'general/researcher', version: '1.0.0', owner: 'team-owner' });
    registry.registerAgentVersion('ver_meta_a', { id: 'ver_meta_a', role: 'general/researcher', version: '1.2.0', owner: 'team-owner' });
    registry.setAgentRolloutPolicy('ver_meta_a', { strategy: 'percentage', candidate_version: '1.2.0', percentage: 25 });
    const policy = registry.getAgentRolloutPolicy('ver_meta_a');
    assert.equal(policy?.strategy, 'percentage');
    assert.equal(policy && 'candidate_version' in policy ? policy.candidate_version : '', '1.2.0');
    assert.equal(typeof (policy && 'salt' in policy ? policy.salt : undefined), 'string');

    registry.registerAgentVersion('ver_meta_a', { id: 'ver_meta_a', role: 'general/researcher', version: '1.1.0', owner: 'team-owner' });
    registry.deprecateAgentVersion('ver_meta_a', '1.1.0', 'known regression in 1.1.0');

    const versions = registry.listAgentVersions('ver_meta_a');
    const v11 = versions.find((v) => v.version === '1.1.0');
    const v10 = versions.find((v) => v.version === '1.0.0');
    assert.equal(v11?.owner, 'team-owner');
    assert.equal(v11?.deprecation_note, 'known regression in 1.1.0');
    assert.equal(v10?.active, true);
    assert.equal(v10?.owner, 'team-owner');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function sampleFormValues(overrides: Record<string, unknown> = {}) {
  return {
    id: 'custom_v', role: 'general/researcher', description: 'custom agent', enabled: true,
    chat_exposure: 'assistant', version: '1.0.0', owner: 'initial_owner',
    compatibility_platforms: ['darwin'], compatibility_architectures: 'arm64, x64',
    soul: '', persona_overlay: '', skills: ['coding/tdd'], mcp_tools: [{ server: 'ctx7', allow: ['resolve-library-id'] }],
    memory_namespace: 'agent:custom_v', reasoning_style: '', model_tier: '', focus_bias: ['security'],
    preferred_worker: '', network_scope: '', data_policy: 'cloud_allowed',
    allowed_workflows: [], delegation_enabled: true, whitelistMode: 'all', allowed_subagents: [],
    ...overrides,
  };
}

test('buildRegisterVersionPayload produces AgentDefinitionSchema-strict-valid bodies and drops blank optional fields', () => {
  const { buildRegisterVersionPayload } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const v = sampleFormValues({
    mcp_tools: [{ server: 'ctx7', allow: ['query-docs'] }, { server: 'empty_srv', allow: [] }],
  });
  const res = buildRegisterVersionPayload(v as any, 'team_owner', '1.1.0');
  assert.equal(res.ok, true, res.ok ? '' : res.error);
  const body = res.body;
  const parsed = AgentDefinitionSchema.safeParse(body);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal('whitelistMode' in body, false);
  assert.equal('active_version' in body, false);
  assert.equal('soul' in body, false);
  assert.equal('persona_overlay' in body, false);
  assert.equal('preferred_worker' in body, false);
  assert.deepEqual(JSON.parse(JSON.stringify(body.compatibility)), { platforms: ['darwin'], architectures: ['arm64', 'x64'] });
  assert.deepEqual(JSON.parse(JSON.stringify(body.mcp_tools)), [{ server: 'ctx7', allow: ['query-docs'] }]);

  const withSoul = buildRegisterVersionPayload({ ...v, soul: '  专属灵魂设定  ' } as any, 'team_owner', '1.1.1');
  assert.equal(withSoul.ok, true);
  assert.equal(withSoul.body['soul'], '专属灵魂设定');
  assert.equal(AgentDefinitionSchema.safeParse(withSoul.body).success, true);

  const emptyMcp = buildRegisterVersionPayload(sampleFormValues({ mcp_tools: [] }) as any, 'team_owner', '1.1.2');
  assert.equal(emptyMcp.ok, true);
  assert.deepEqual(Array.from(emptyMcp.body.mcp_tools), []);
  assert.equal(AgentDefinitionSchema.safeParse(emptyMcp.body).success, true);
});

test('buildRegisterVersionPayload locks active owner and validates semver, role, description and worker ref', () => {
  const { buildRegisterVersionPayload } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const base = sampleFormValues({ owner: 'unsaved_edited_owner' });
  const ok = buildRegisterVersionPayload(base as any, 'locked_owner', '2.0.0-beta.1');
  assert.equal(ok.ok, true);
  assert.equal(ok.body.owner, 'locked_owner');

  for (const badVer of ['1.0', 'v1.0.0', '1.0.0.0']) {
    assert.equal(buildRegisterVersionPayload(base as any, 'locked_owner', badVer).ok, false);
  }
  assert.equal(buildRegisterVersionPayload({ ...base, role: 'noroleslash' } as any, 'locked_owner', '2.0.0').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...base, role: '' } as any, 'locked_owner', '2.0.0').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...base, description: 'x'.repeat(513) } as any, 'locked_owner', '2.0.0').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...base, preferred_worker: 'BAD WORKER!' } as any, 'locked_owner', '2.0.0').ok, false);
});

test('version reason validation and action body builders enforce 3-512 chars and deprecate note field', () => {
  const { validateVersionReason, buildVersionActionBody } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  assert.equal(typeof validateVersionReason('ab'), 'string');
  assert.equal(typeof validateVersionReason('x'.repeat(513)), 'string');
  assert.equal(validateVersionReason('合理原因'), null);
  assert.equal(validateVersionReason('  abc  '), null);
  assert.equal(typeof validateVersionReason('x'.repeat(513)), 'string');
  const dep = buildVersionActionBody('deprecate', '1.2.0', '  已弃用原因  ');
  assert.equal(dep.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(dep.body)), { version: '1.2.0', note: '已弃用原因' });
  const act = buildVersionActionBody('activate', '1.2.0', 'good reason', true);
  assert.equal(act.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(act.body)), { version: '1.2.0', reason: 'good reason', allow_deprecated: true });
  const actFalse = buildVersionActionBody('rollback', '1.0.0', 'rollback reason', false);
  assert.equal('allow_deprecated' in actFalse.body, false);
  assert.equal(buildVersionActionBody('activate', '1.0.0', 'no').ok, false);
});

test('rollout body strips salt from prefilled percentage policy and wraps in policy envelope', () => {
  const { rolloutPolicyToFormState, buildRolloutPolicyBody } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const serverPolicy = { strategy: 'percentage', candidate_version: '1.2.0', percentage: 25, salt: 'server-generated-secret-salt-123456' };
  const st = rolloutPolicyToFormState(serverPolicy as any);
  assert.equal(st.strategy, 'percentage');
  assert.equal(st.candidate_version, '1.2.0');
  assert.equal(st.percentage, 25);
  const body = buildRolloutPolicyBody(st);
  assert.equal(body.ok, true);
  assert.equal(body.body.policy.strategy, 'percentage');
  assert.equal(body.body.policy.percentage, 25);
  assert.equal('salt' in body.body.policy, false);
  assert.equal(JSON.stringify(body).includes('salt'), false);

  assert.equal(buildRolloutPolicyBody({ ...st, percentage: 101 }).ok, false);
  assert.equal(buildRolloutPolicyBody({ ...st, percentage: '' }).ok, false);
  assert.deepEqual(JSON.parse(JSON.stringify(buildRolloutPolicyBody({ ...st, strategy: 'none' }).body)), { policy: null });
});

test('allowlist rollout dedupes and validates IDs, candidate versions exclude ineligible', () => {
  const { buildRolloutPolicyBody, candidateRolloutVersions } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const res = buildRolloutPolicyBody({ strategy: 'allowlist', candidate_version: '1.2.0', percentage: '', initiatorIdsText: 'user_a\nuser_b\nuser_a\n\n' });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(res.body.policy)), { strategy: 'allowlist', candidate_version: '1.2.0', initiator_ids: ['user_a', 'user_b'] });
  assert.equal(buildRolloutPolicyBody({ strategy: 'allowlist', candidate_version: '1.2.0', percentage: '', initiatorIdsText: 'bad id!' }).ok, false);
  assert.equal(buildRolloutPolicyBody({ strategy: 'allowlist', candidate_version: '1.2.0', percentage: '', initiatorIdsText: '  ' }).ok, false);

  const versions = [
    { version: '1.0.0', active: true, enabled: true, deprecated: false },
    { version: '1.1.0', active: false, enabled: true, deprecated: false },
    { version: '1.2.0', active: false, enabled: false, deprecated: false },
    { version: '1.3.0', active: false, enabled: true, deprecated: true },
  ];
  assert.deepEqual(Array.from(candidateRolloutVersions(versions as any)), ['1.1.0']);
});
