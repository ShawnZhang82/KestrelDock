import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('Agent action policy keeps built-in Agents read-only and blocks disabled chat', () => {
  const { getAgentActionPolicy } = loadPureTsModule('web/src/features/agents/agent-lifecycle.ts');
  const builtIn = getAgentActionPolicy({ id: 'builtin:coding/scout', source: 'builtin_role', effective_enabled: true });
  assert.equal(builtIn.canEdit, false);
  assert.equal(builtIn.canSave, false);
  assert.equal(builtIn.canDelete, false);
  assert.equal(builtIn.canChat, false);
  assert.ok(builtIn.reason.length > 0);
  const generalAssistant = getAgentActionPolicy({ id: 'general-assistant', source: 'builtin_role', chat_exposure: 'assistant', effective_enabled: true });
  assert.equal(generalAssistant.canChat, true);

  const roleAlias = getAgentActionPolicy({ id: 'role:coding/my', source: 'role_alias', effective_enabled: true });
  assert.equal(roleAlias.canEdit, false);
  assert.equal(roleAlias.canSave, false);
  assert.equal(roleAlias.canDelete, false);

  const disabled = getAgentActionPolicy({ id: 'builtin:ops/deployer', source: 'builtin_role', effective_enabled: false });
  assert.equal(disabled.canChat, false);
  assert.ok(disabled.reason.length > 0);

  const custom = getAgentActionPolicy({ id: 'custom_scout' });
  assert.equal(custom.canEdit, true);
  assert.equal(custom.canSave, true);
  assert.equal(custom.canDelete, true);
  assert.equal(custom.canChat, true);
});

test('Agent deletion requires confirmation and blocks built-in deletion without API calls', async () => {
  const { requestAgentDeletion } = loadPureTsModule('web/src/features/agents/agent-lifecycle.ts');
  const custom = { id: 'custom_scout' };
  const calls: string[] = [];
  const deleteAgent = async (id: string) => { calls.push(id); };

  const cancelled = await requestAgentDeletion(custom, () => false, deleteAgent);
  assert.equal(cancelled, false);
  assert.deepEqual(calls, []);

  const accepted = await requestAgentDeletion(custom, () => true, deleteAgent);
  assert.equal(accepted, true);
  assert.deepEqual(calls, ['custom_scout']);

  let confirmationCalls = 0;
  const builtInResult = await requestAgentDeletion(
    { id: 'builtin:coding/scout', source: 'builtin_role', effective_enabled: true },
    () => { confirmationCalls++; return true; },
    deleteAgent,
  );
  assert.equal(builtInResult, false);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(calls, ['custom_scout']);
});
