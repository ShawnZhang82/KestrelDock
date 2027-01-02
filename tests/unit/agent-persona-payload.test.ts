import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const ROOT = process.cwd();

function loadModule(relPath: string, cache = new Map<string, any>()): Record<string, any> {
  const full = path.resolve(ROOT, relPath);
  if (cache.has(full)) return cache.get(full);
  const code = ts.transpileModule(fs.readFileSync(full, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: full,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  cache.set(full, mod.exports);
  const req = (id: string) => {
    if (!id.startsWith('.')) throw new Error(`Unexpected runtime import: ${id}`);
    const dep = path.resolve(path.dirname(full), id.replace(/\.js$/, '.ts'));
    return loadModule(path.relative(ROOT, dep), cache);
  };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, req);
  return mod.exports;
}

test('detail roundtrip preserves tools tri-state and identity defaults', () => {
  const { agentDetailToFormValues } = loadModule('web/src/features/agents/agent-form-payload.ts');
  const explicitEmpty = agentDetailToFormValues({ id: 'a', tools: [], nickname: '小 A', avatar: 'preset:cat' }, 'assistant');
  assert.equal(explicitEmpty.tools_mode, 'custom');
  assert.deepEqual(explicitEmpty.tools, []);
  assert.equal(explicitEmpty.nickname, '小 A');
  assert.equal(explicitEmpty.avatar, 'preset:cat');

  const inherit = agentDetailToFormValues({ id: 'b', extra_tools: ['office_read'] }, 'assistant');
  assert.equal(inherit.tools_mode, 'inherit');
  assert.equal(inherit.nickname, '');
  assert.equal(inherit.avatar, '');
});

test('basicValuesToUpsertBody never carries persona keys and keeps basic settings', () => {
  const { agentDetailToFormValues, basicValuesToUpsertBody } = loadModule('web/src/features/agents/agent-form-payload.ts');
  const vals = agentDetailToFormValues({ id: 'a', role: 'ops/operator', permission_profile: 'trusted_auto' }, 'assistant');
  vals.model_tier = 'fast';
  vals.model_backend = '';
  vals.model_id = '';
  const body = basicValuesToUpsertBody(vals, true);
  for (const forbidden of ['soul', 'persona_overlay', 'skills', 'mcp_tools', 'tools', 'extra_tools', 'description', 'nickname', 'avatar', 'focus_bias', 'reasoning_style']) {
    assert.equal(forbidden in body, false, `basic body must not contain ${forbidden}`);
  }
  assert.equal(body.role, 'ops/operator');
  assert.equal(body.permission_profile, 'trusted_auto');
  assert.equal(body.model_tier, 'fast');
});

test('personaValuesToPatchBody sends null for clear, [] for explicit tools, and preserves extra_tools on inherit', () => {
  const { agentDetailToFormValues, personaValuesToPatchBody } = loadModule('web/src/features/agents/agent-form-payload.ts');
  const inherit = agentDetailToFormValues({ id: 'a', extra_tools: ['office_create_docx'] }, 'assistant');
  inherit.soul = '';
  const b1 = personaValuesToPatchBody(inherit);
  assert.equal(b1.tools, null);
  assert.equal('extra_tools' in b1, false, 'inherit tools must not wipe existing extra_tools');
  assert.equal(b1.soul, null);
  assert.equal('model_tier' in b1, false);

  const custom = { ...inherit, tools_mode: 'custom' as const, tools: [] };
  const b2 = personaValuesToPatchBody(custom);
  assert.deepEqual(b2.tools, []);
  assert.deepEqual(b2.extra_tools, []);

  const noneMcp = { ...inherit, mcp_tools_mode: 'none' as const };
  assert.deepEqual(personaValuesToPatchBody(noneMcp).mcp_tools, []);
  const inheritMcp = { ...inherit, mcp_tools_mode: 'inherit' as const };
  assert.equal(personaValuesToPatchBody(inheritMcp).mcp_tools, null);
  assert.equal('data_policy' in personaValuesToPatchBody(inheritMcp), false);

  const upgradedDp = { ...inherit, data_policy: 'cloud_allowed' as const, persona_data_policy_override: 'cloud_allowed' as const };
  assert.equal(personaValuesToPatchBody(upgradedDp).data_policy, 'cloud_allowed');
});

test('personaValuesToPatchBody rejects empty custom MCP to avoid silent disable-all', () => {
  const { agentDetailToFormValues, personaValuesToPatchBody } = loadModule('web/src/features/agents/agent-form-payload.ts');
  const vals = agentDetailToFormValues({ id: 'a' }, 'assistant');
  assert.throws(
    () => personaValuesToPatchBody({ ...vals, mcp_tools_mode: 'custom', mcp_tools: [] }),
    /自定义 MCP/,
  );
});

test('formValuesToUpsertBody full body, version payload, and buildAgentSaveRequest dispatch cleanly', () => {
  const formMod = loadModule('web/src/features/agents/agent-form-payload.ts');
  const govMod = loadModule('web/src/features/agents/version-governance-model.ts');
  const vals = formMod.agentDetailToFormValues({ id: 'a', role: 'general/researcher' }, 'assistant');
  vals.nickname = '阿 A';
  vals.avatar = '🦊';
  vals.tools_mode = 'custom';
  vals.tools = ['read', 'read'];

  const full = formMod.formValuesToUpsertBody(vals, false);
  assert.equal(full.nickname, '阿 A');
  assert.equal(full.avatar, '🦊');
  assert.deepEqual(full.tools, ['read']);

  const versionRes = govMod.buildRegisterVersionPayload(vals, 'local', '2.0.0');
  assert.equal(versionRes.ok, true);
  assert.deepEqual(versionRes.body.tools, ['read']);
  assert.equal('nickname' in versionRes.body, false);
  assert.equal('avatar' in versionRes.body, false);

  const pReq = formMod.buildAgentSaveRequest(vals, 'persona', true);
  assert.equal(pReq.method, 'PATCH');
  assert.equal('role' in pReq.body, false);
  assert.equal('model_backend' in pReq.body, false);

  const bReq = formMod.buildAgentSaveRequest(vals, 'basic', true);
  assert.equal(bReq.method, 'PUT');
  assert.equal('soul' in bReq.body, false);
  assert.equal('skills' in bReq.body, false);
  assert.equal(bReq.body.role, 'general/researcher');

  const cReq = formMod.buildAgentSaveRequest(vals, 'all', false);
  assert.equal(cReq.method, 'PUT');
  assert.equal('role' in cReq.body && 'skills' in cReq.body, true);
});


test('chat_pinned defaults true, roundtrips false, and is emitted in persona/basic/all save bodies', () => {
  const { agentDetailToFormValues, personaValuesToPatchBody, basicValuesToUpsertBody, formValuesToUpsertBody } =
    loadModule('web/src/features/agents/agent-form-payload.ts');
  const defVals = agentDetailToFormValues({ id: 'general-assistant' }, 'assistant');
  assert.equal(defVals.chat_pinned, true);

  const unpinned = agentDetailToFormValues({ id: 'kimi_code_assistant', chat_pinned: false }, 'assistant');
  assert.equal(unpinned.chat_pinned, false);
  assert.equal(personaValuesToPatchBody(unpinned).chat_pinned, false);
  assert.equal(basicValuesToUpsertBody(unpinned, true).chat_pinned, false);
  assert.equal(formValuesToUpsertBody(unpinned, true).chat_pinned, false);

  unpinned.chat_pinned = true;
  assert.equal(personaValuesToPatchBody(unpinned).chat_pinned, true);
  assert.equal(basicValuesToUpsertBody(unpinned, true).chat_pinned, true);
  assert.equal(formValuesToUpsertBody(unpinned, true).chat_pinned, true);
});
