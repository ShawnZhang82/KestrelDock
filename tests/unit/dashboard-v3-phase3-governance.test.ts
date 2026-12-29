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

test('permission profile pure model, form payload roundtrip and simplified permission UI wiring', () => {
  const pm = loadPureTsModule('web/src/features/agents/permission-profile-model.ts');
  assert.equal(pm['inferPermissionProfileFromLegacy']({ write_access: 'none', permission_tier: 'read' }), 'read_only');
  assert.equal(pm['inferPermissionProfileFromLegacy']({ write_access: 'artifacts_only', permission_tier: 'read' }), 'read_only');
  assert.equal(pm['inferPermissionProfileFromLegacy']({ write_access: 'isolated_worktree', permission_tier: 'write' }), 'daily_collab');
  assert.equal(pm['inferPermissionProfileFromLegacy']({ write_access: 'none', permission_tier: 'deploy' }), 'trusted_auto');
  assert.equal(pm['defaultSubagentPolicyForProfile']('read_only'), 'always_ask');
  assert.equal(pm['defaultSubagentPolicyForProfile']('daily_collab'), 'auto_review');
  assert.equal(pm['defaultSubagentPolicyForProfile']('trusted_auto'), 'auto_all');
  assert.equal(pm['parsePermissionProfileId']('invalid'), null);

  const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
  const freshVals = agentDetailToFormValues({ role: 'general/researcher' }, 'assistant');
  assert.equal(freshVals.permission_profile, 'inherit');
  assert.equal(formValuesToUpsertBody(freshVals, false)['permission_profile'], null);

  const tplVals = agentDetailToFormValues({ role: 'general/researcher', write_access: 'none', permission_tier: 'read' }, 'assistant');
  assert.equal(tplVals.permission_profile, 'inherit');
  const savedVals = agentDetailToFormValues({ permission_profile: 'trusted_auto', effective_permission_profile: 'trusted_auto' }, 'assistant');
  assert.equal(savedVals.permission_profile, 'trusted_auto');
  assert.equal(formValuesToUpsertBody(savedVals, true)['permission_profile'], 'trusted_auto');
  const resetVals = { ...savedVals, permission_profile: 'inherit' };
  assert.equal(formValuesToUpsertBody(resetVals, true)['permission_profile'], null);

  const root = process.cwd();
  const agentForm = ['AgentConfigForm.tsx', 'BasicConfigSection.tsx', 'PersonaConfigSection.tsx']
    .map((f) => fs.readFileSync(path.join(root, 'web/src/features/agents', f), 'utf8'))
    .join('\n');
  assert.ok(agentForm.includes('data-permission-profile-card'));
  assert.ok(agentForm.includes('defaultSubagentPolicyForProfile(p)'));
  const rolesPanel = fs.readFileSync(path.join(root, 'web/src/features/agents/RolesPanel.tsx'), 'utf8');
  assert.ok(rolesPanel.includes('data-role-permission-baseline'));
  const drawer = fs.readFileSync(path.join(root, 'web/src/components/InspectorDrawer.tsx'), 'utf8');
  assert.ok(drawer.includes('data-approval-batch-bar'));
  assert.ok(drawer.includes('decideBatchWorkflow'));
});

test('Dashboard modal error slots, unified ConfirmDialog, group lead preview and pagination guards', async () => {
  const root = process.cwd();
  const modalSrc = fs.readFileSync(path.join(root, 'web/src/components/ModalDialog.tsx'), 'utf8');
  assert.ok(modalSrc.includes('data-modal-error') && modalSrc.includes('role="alert"'));
  const confirmSrc = fs.readFileSync(path.join(root, 'web/src/components/ConfirmDialog.tsx'), 'utf8');
  assert.ok(confirmSrc.includes('<ModalDialog') && !confirmSrc.includes('window.confirm'));

  for (const rel of [
    'web/src/features/agents/TeamsPanel.tsx',
    'web/src/features/agents/AssistantsPanel.tsx',
    'web/src/features/agents/SubagentsPanel.tsx',
    'web/src/features/agents/RolesPanel.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!src.includes('window.confirm'), `${rel} should not use native window.confirm`);
    assert.ok(src.includes('error={formError}'), `${rel} must pass formError into ModalDialog error slot`);
    assert.ok(src.includes('<ConfirmDialog'), `${rel} must render shared ConfirmDialog`);
  }

  const pagBar = fs.readFileSync(path.join(root, 'web/src/components/PaginationBar.tsx'), 'utf8');
  assert.ok(pagBar.includes('totalPages > 1 &&') && pagBar.includes('共 0 条'));

  const agentForm = ['AgentConfigForm.tsx', 'BasicConfigSection.tsx', 'PersonaConfigSection.tsx']
    .map((f) => fs.readFileSync(path.join(root, 'web/src/features/agents', f), 'utf8'))
    .join('\n');
  assert.ok(agentForm.includes("subagent_policy: mode === 'assistant' ? 'auto_review' : 'auto_all'"));

  const appSrc = fs.readFileSync(path.join(root, 'web/src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('groupChat.customDraft'));

  const gcModel = loadPureTsModule('web/src/features/chat/group-chat-model.ts');
  const preview = gcModel['previewGroupMembersFromTeam']({
    members: [{ memberId: 'm1', roleId: 'general/kimi_code_chat', agentId: 'kimi_code_assistant', label: null }],
    leadAgentId: 'general-assistant',
  }, (aid: string) => (aid === 'general-assistant' ? 'general/researcher' : undefined));
  assert.equal(preview.length, 2);
  const lead = preview.find((m: { isCoordinator: boolean }) => m.isCoordinator);
  assert.equal(lead.agentId, 'general-assistant');
  assert.equal(lead.roleId, 'general/researcher');
  assert.equal(preview[0].isCoordinator, false);

  const roleModel = loadPureTsModule('web/src/features/agents/role-form-model.ts');
  const newRole = roleModel['roleToFormState']('custom', '', {});
  assert.ok(newRole.soulContent.trim().length > 20, 'new role form prefill must provide non-empty SOUL skeleton');
  const editRole = roleModel['roleToFormState']('coding', 'scout', { soulContent: 'CUSTOM_SOUL' });
  assert.equal(editRole.soulContent, 'CUSTOM_SOUL');
});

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

test('buildAgentRunsQuery validates status, limit and since and normalizeAgentRunSummary computes duration', () => {
  const { buildAgentRunsQuery, normalizeAgentRunSummary, RUN_STATUS_OPTIONS } = loadPureTsModule('web/src/features/agents/ops/ops-model.ts');
  assert.equal(RUN_STATUS_OPTIONS.length, 9);
  const res = buildAgentRunsQuery({ agent_id: 'a1', agent_version: '1.0.0', status: 'succeeded', node_id: 'mac-m5', since: '2026-12-27T10:00:00.000Z', limit: 20 });
  assert.equal(res.ok, true);
  const sp = new URLSearchParams(res.query);
  assert.equal(sp.get('agent_id'), 'a1');
  assert.equal(sp.get('agent_version'), '1.0.0');
  assert.equal(sp.get('status'), 'succeeded');
  assert.equal(sp.get('node_id'), 'mac-m5');
  assert.equal(sp.get('since'), '2026-12-27T10:00:00.000Z');
  assert.equal(sp.get('limit'), '20');

  assert.equal(buildAgentRunsQuery({ status: 'bogus' }).ok, false);
  assert.equal(buildAgentRunsQuery({ limit: 500 }).ok, false);
  assert.equal(buildAgentRunsQuery({ limit: 0 }).ok, false);
  assert.equal(buildAgentRunsQuery({ since: 'not-a-date' }).ok, false);
  assert.equal(buildAgentRunsQuery({}).query, '');

  const norm = normalizeAgentRunSummary({
    run_id: 'r1', agent_id: null, agent_version: null, role: 'general/researcher', status: 'succeeded', node_id: 'local',
    trace_id: null, parent_run_id: null, created_at: '2026-12-27T10:00:00.000Z', started_at: '2026-12-27T10:00:01.000Z', finished_at: '2026-12-27T10:00:03.500Z',
    summary: 'done', stop_reason: 'objective_completed', turns_used: 2, tool_calls_used: 3, tokens_used: 100, child_runs_count: 1, artifacts_count: 2,
  } as any);
  assert.equal(norm.runId, 'r1');
  assert.equal(norm.agentId, '—');
  assert.equal(norm.agentVersion, '—');
  assert.equal(norm.durationMs, 2500);
  assert.equal(norm.childRunsCount, 1);
  assert.equal(normalizeAgentRunSummary({ run_id: 'r2', started_at: '2026-12-27T10:00:01Z', finished_at: null } as any).durationMs, null);
});

test('buildQualityQuery enforces schema bounds (min_sample 5-100, limit 100-5000, days 1-365) and enums', () => {
  const { buildQualityQuery, DIFFICULTY_BANDS } = loadPureTsModule('web/src/features/agents/ops/ops-model.ts');
  assert.deepEqual(Array.from(DIFFICULTY_BANDS), ['low', 'medium', 'high', 'unclassified']);
  assert.deepEqual(JSON.parse(JSON.stringify(buildQualityQuery({}))), { ok: true, query: '' });
  assert.equal(buildQualityQuery({ min_sample_size: 2 }).ok, false);
  assert.equal(buildQualityQuery({ min_sample_size: 200 }).ok, false);
  assert.equal(buildQualityQuery({ limit: 50 }).ok, false);
  assert.equal(buildQualityQuery({ days: 0 }).ok, false);
  assert.equal(buildQualityQuery({ days: 400 }).ok, false);
  assert.equal(buildQualityQuery({ difficulty_band: 'hard' }).ok, false);
  assert.equal(buildQualityQuery({ task_class: 'Bad Class' }).ok, false);
  const ok = buildQualityQuery({ agent_id: 'my_a', days: 7, min_sample_size: 5, limit: 100, difficulty_band: 'medium', task_class: 'coding' });
  assert.equal(ok.ok, true);
  const sp = new URLSearchParams(ok.query);
  assert.equal(sp.get('agent_id'), 'my_a');
  assert.equal(sp.get('days'), '7');
  assert.equal(sp.get('min_sample_size'), '5');
  assert.equal(sp.get('limit'), '100');
  assert.equal(sp.get('difficulty_band'), 'medium');
});

test('buildRouteSimulatorBody sends exact backend schema fields and never v2 broken keys', () => {
  const { buildRouteSimulatorBody } = loadPureTsModule('web/src/features/agents/ops/ops-model.ts');
  const res = buildRouteSimulatorBody({
    task_class: 'coding/reviewer', requiredToolsText: 'fs_read, git_diff, fs_read', backend: 'bk1', model_id: 'm1',
    min_context_tokens: 4096, min_output_tokens: 1024, allow_partial: true, verify: true,
  });
  assert.equal(res.ok, true);
  const b = res.body;
  assert.equal(b.task_class, 'coding/reviewer');
  assert.deepEqual(Array.from(b.required_tools), ['fs_read', 'git_diff']);
  assert.equal(b.backend, 'bk1');
  assert.equal(b.model_id, 'm1');
  assert.equal(b.min_context_tokens, 4096);
  assert.equal(b.min_output_tokens, 1024);
  assert.equal(b.allow_partial, true);
  assert.equal(b.verify, true);
  assert.equal('role' in b, false);
  assert.equal('maxPermissionTier' in b, false);
  assert.equal('requiredTools' in b, false);

  assert.equal(buildRouteSimulatorBody({ task_class: '' }).ok, false);
  assert.equal(buildRouteSimulatorBody({ task_class: 'Coding' }).ok, false);
  assert.equal(buildRouteSimulatorBody({ task_class: 'a b' }).ok, false);
  assert.equal(buildRouteSimulatorBody({ task_class: 'coding', min_context_tokens: 0 }).ok, false);
  assert.equal(buildRouteSimulatorBody({ task_class: 'general' }).ok, true);
  const fmt = loadPureTsModule('web/src/features/agents/ops/ops-model.ts');
  assert.equal(fmt.fmtPct(0.85), '85.0%');
  assert.equal(fmt.fmtPct(null), '—');
  assert.equal(fmt.fmtMs(null), '—');
  assert.equal(fmt.fmtMs(123.4), '123ms');
});

test('mcp_tools inherit vs none vs custom maps to exact wire values on PUT and register POST', () => {
  const { buildRegisterVersionPayload } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');

  const inheritForm = agentDetailToFormValues({ id: 'inh_a', mcp_tools: undefined } as any, 'assistant');
  assert.equal(inheritForm.mcp_tools_mode, 'inherit');
  const putInherit = formValuesToUpsertBody(inheritForm, true);
  assert.equal(putInherit.mcp_tools, null); // backend upsertAgent converts null -> undefined (inherit)
  const regInherit = buildRegisterVersionPayload(inheritForm, 'local', '1.0.1');
  assert.equal(regInherit.ok, true);
  assert.equal('mcp_tools' in regInherit.body, false); // strict schema optional omit = inherit
  assert.equal(AgentDefinitionSchema.safeParse(regInherit.body).success, true);

  const noneForm = agentDetailToFormValues({ id: 'none_a', mcp_tools: [] } as any, 'assistant');
  assert.equal(noneForm.mcp_tools_mode, 'none');
  const regNone = buildRegisterVersionPayload(noneForm, 'local', '1.0.1');
  assert.equal(regNone.ok, true);
  assert.deepEqual(Array.from(regNone.body.mcp_tools), []);
  assert.deepEqual(Array.from(formValuesToUpsertBody(noneForm, true).mcp_tools), []);

  const customForm = { ...sampleFormValues({ mcp_tools: [] }), mcp_tools_mode: 'custom' };
  assert.equal(buildRegisterVersionPayload(customForm as any, 'local', '1.0.1').ok, false);

  const customValid = { ...sampleFormValues({ mcp_tools: [{ server: 'ctx7', allow: ['query-docs'] }] }), mcp_tools_mode: 'custom' };
  const regCustom = buildRegisterVersionPayload(customValid as any, 'local', '1.0.2');
  assert.equal(regCustom.ok, true);
  assert.equal(regCustom.body.mcp_tools.length, 1);
  assert.equal(formValuesToUpsertBody({ ...inheritForm, mcp_tools_mode: 'custom' } as any, true).mcp_tools.length, 0);
});

test('buildRegisterVersionPayload pre-validates architecture regex, focus_bias and allowed_workflows bounds', () => {
  const { buildRegisterVersionPayload } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  assert.equal(buildRegisterVersionPayload({ ...sampleFormValues(), compatibility_architectures: 'ARM64' } as any, 'o', '1.0.1').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...sampleFormValues(), focus_bias: ['x'.repeat(49)] } as any, 'o', '1.0.1').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...sampleFormValues(), focus_bias: Array.from({ length: 9 }, (_, i) => 't' + i) } as any, 'o', '1.0.1').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...sampleFormValues(), allowed_workflows: Array.from({ length: 17 }, (_, i) => 'wf_' + i) } as any, 'o', '1.0.1').ok, false);
  assert.equal(buildRegisterVersionPayload({ ...sampleFormValues(), allowed_workflows: ['Bad Workflow!'] } as any, 'o', '1.0.1').ok, false);
});

test('rollout form draft survives plain refresh and version registration, resets on mount/action/save', () => {
  const { shouldReloadRolloutFormOnRefresh } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  assert.equal(shouldReloadRolloutFormOnRefresh('mount'), true);
  assert.equal(shouldReloadRolloutFormOnRefresh('version-action'), true);
  assert.equal(shouldReloadRolloutFormOnRefresh('rollout-saved'), true);
  assert.equal(shouldReloadRolloutFormOnRefresh('refresh'), false);
  assert.equal(shouldReloadRolloutFormOnRefresh('register'), false);
});

test('candidateRolloutVersions excludes incompatible candidates that would always 409', () => {
  const { candidateRolloutVersions } = loadPureTsModule('web/src/features/agents/version-governance-model.ts');
  const versions = [
    { version: '1.1.0', active: false, enabled: true, deprecated: false, compatible: true },
    { version: '1.2.0', active: false, enabled: true, deprecated: false, compatible: false },
  ];
  assert.deepEqual(Array.from(candidateRolloutVersions(versions)), ['1.1.0']);
});
