import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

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

test('partitionAgentsByExposure separates management lists regardless of enabled state', () => {
  const { partitionAgentsByExposure } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const asst = { id: 'general-assistant', chat_exposure: 'assistant', effective_enabled: true };
  const disabledAsst = { id: 'my_off', chat_exposure: 'assistant', effective_enabled: false };
  const sub = { id: 'builtin:coding/scout', chat_exposure: 'subagent', effective_enabled: true };
  const customSub = { id: 'audit_sub', chat_exposure: 'subagent', effective_enabled: true };
  const p = partitionAgentsByExposure([asst, disabledAsst, sub, customSub]);
  assert.deepEqual(p.assistants.map((a: { id: string }) => a.id), ['general-assistant', 'my_off']);
  assert.deepEqual(p.subagents.map((a: { id: string }) => a.id), ['builtin:coding/scout', 'audit_sub']);
});

test('getAgentActionPolicy allows editing/deleting built-in subagents via overlay but never chats them', () => {
  const { getAgentActionPolicy } = loadPureTsModule('web/src/features/agents/agent-lifecycle.ts');
  const builtinSub = getAgentActionPolicy({ id: 'builtin:coding/scout', source: 'builtin_role', chat_exposure: 'subagent', effective_enabled: true });
  assert.equal(builtinSub.canChat, false);
  assert.equal(builtinSub.canEdit, true);
  assert.equal(builtinSub.canSave, true);
  assert.equal(builtinSub.canDelete, true);
  assert.equal(builtinSub.canResetDefault, true);

  const general = getAgentActionPolicy({ id: 'general-assistant', source: 'builtin_role', chat_exposure: 'assistant', effective_enabled: true });
  assert.equal(general.canChat, true);
  assert.equal(general.canEdit, true);
  assert.equal(general.canDelete, false);
  assert.equal(general.canResetDefault, true);

  const customSub = getAgentActionPolicy({ id: 'audit_sub', chat_exposure: 'subagent', source: 'local_registry', effective_enabled: true });
  assert.equal(customSub.canChat, false);
  assert.equal(customSub.canDelete, true);

  const disabledAsst = getAgentActionPolicy({ id: 'off_a', chat_exposure: 'assistant', source: 'local_registry', effective_enabled: false });
  assert.equal(disabledAsst.canChat, false);
  assert.equal(disabledAsst.canDelete, true);
});

test('agent form payload mapper handles defaults, whitelist modes and explicit clears', () => {
  const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule(
    'web/src/features/agents/agent-form-payload.ts',
  );
  const blank = agentDetailToFormValues({ id: '' }, 'assistant');
  assert.equal(blank.chat_exposure, 'assistant');
  assert.equal(blank.role, 'general/researcher');
  assert.equal(blank.data_policy, 'cloud_allowed');
  assert.equal(blank.delegation_enabled, true);
  assert.equal(blank.whitelistMode, 'all');

  const sub = agentDetailToFormValues({ id: 'audit_sub', role: 'coding/scout', chat_exposure: 'subagent' }, 'subagent');
  assert.equal(sub.chat_exposure, 'subagent');
  assert.equal(sub.delegation_enabled, false);

  const selected = agentDetailToFormValues(
    { id: 'a', allowed_subagents: [], soul: 'S', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] },
    'assistant',
  );
  assert.equal(selected.whitelistMode, 'selected');
  assert.deepEqual(Array.from(selected.allowed_subagents), []);

  const editBody = formValuesToUpsertBody(
    {
      ...selected,
      id: 'a',
      role: 'general/researcher',
      soul: '   ',
      allowed_subagents: undefined,
      whitelistMode: 'all',
      mcp_tools: [],
      network_scope: '',
      persona_overlay: '',
    },
    true,
  );
  assert.equal(editBody.soul, null);
  assert.equal(editBody.allowed_subagents, null);
  assert.deepEqual(Array.from(editBody.mcp_tools as unknown[]), []);
  assert.equal(editBody.network_scope, null);
  assert.equal(editBody.delegation_enabled, true);
  assert.equal(editBody.data_policy, 'cloud_allowed');

  const createBody = formValuesToUpsertBody({ ...blank, id: 'new_a', allowed_subagents: [] }, false);
  assert.equal('soul' in createBody, false);
  assert.deepEqual(Array.from(createBody.allowed_subagents as unknown[]), []);
});

test('attachChildRunsToLastAssistant attaches badges only to last assistant without mutating input', () => {
  const { attachChildRunsToLastAssistant } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const input: Array<Record<string, any>> = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ];
  const runs = [{ run_id: 'c1', role: 'coding/scout', agent_id: 'builtin:coding/scout', status: 'succeeded', summary: 'ok' }];
  const out = attachChildRunsToLastAssistant(input, runs);
  assert.notEqual(out, input);
  assert.equal(out[1].child_runs, undefined);
  assert.equal(out[3].child_runs.length, 1);
  assert.equal(input[3]?.child_runs, undefined);
  assert.equal(attachChildRunsToLastAssistant(input, []), input);
});

test('normalizeChatMessages preserves child_runs and canSubmitDailyAgentChat blocks non-daily targets', () => {
  const { normalizeChatMessages, canSubmitDailyAgentChat } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const runs = [{ run_id: 'c1', role: 'coding/scout', agent_id: 'x', status: 'succeeded', summary: 'ok' }];
  const norm = normalizeChatMessages([{ role: 'assistant', content: 'hi', child_runs: runs }]);
  assert.equal(norm[0].child_runs.length, 1);
  const chatAgents = [{ id: 'general-assistant', chat_exposure: 'assistant', effective_enabled: true }];
  assert.equal(canSubmitDailyAgentChat('general-assistant', chatAgents), true);
  assert.equal(canSubmitDailyAgentChat('builtin:coding/scout', chatAgents), false);
  assert.equal(canSubmitDailyAgentChat('deleted_agent', chatAgents), false);
});

test('buildApiError extracts string error, object error code/references and status', () => {
  const { buildApiError } = loadPureTsModule('web/src/lib/api-error.ts');
  const e1 = buildApiError({ ok: false, error: 'server timeout at startup' }, 400);
  assert.equal(e1.message, 'server timeout at startup');
  assert.equal(e1.status, 400);
  const e2 = buildApiError({ error: { code: 'role_in_use', message: 'in use', references: ['a'] } }, 409);
  assert.equal(e2.message, 'in use');
  assert.equal(e2.code, 'role_in_use');
  assert.deepEqual(Array.from(e2.references), ['a']);
});
