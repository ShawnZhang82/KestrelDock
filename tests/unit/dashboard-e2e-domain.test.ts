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

test('chat messages normalize senderRole/senderLabel and preserve target identity', () => {
  const { normalizeChatMessages } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const messages = normalizeChatMessages([
    { id: 3, senderRole: 'user', senderLabel: 'You', targetId: 'builtin:coding/scout', content: '记住暗号' },
    { id: 4, senderRole: 'assistant', senderLabel: 'builtin:coding/scout', targetId: 'builtin:coding/scout', content: '已记住' },
  ]);
  assert.equal(messages[0].id, 3);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].senderLabel, 'You');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].senderLabel, 'builtin:coding/scout');
  assert.equal(messages[1].targetId, 'builtin:coding/scout');
});

test('thread and cross-Agent chat state helpers reset and select the right target', () => {
  const { resolveThreadTargetAgent, resetForAgentChat } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(resolveThreadTargetAgent({ threadId: 't1', targetKind: 'agent', targetId: 'custom_one' }), 'custom_one');
  assert.equal(resolveThreadTargetAgent({ threadId: 't2', targetKind: 'team', targetId: 'team_one' }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(resetForAgentChat())), { activeThreadId: null, messages: [] });
});

test('team summaries normalize teamId, coordinationMode, and member roleId', () => {
  const { normalizeTeamSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const teams = normalizeTeamSummaries([{
    teamId: 'team_123',
    name: '验收团队',
    coordinationMode: 'collaborative',
    members: [{ memberId: 'm1', agentId: 'custom_a', roleId: 'copywriting/drafter' }],
  }]);
  assert.equal(teams[0].id, 'team_123');
  assert.equal(teams[0].mode, 'collaborative');
  assert.equal(teams[0].members[0].agentId, 'custom_a');
  assert.equal(teams[0].members[0].role, 'copywriting/drafter');
});

test('agentDisplayName prefers description over name and id', () => {
  const { agentDisplayName } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(agentDisplayName({ id: 'custom_a', description: 'Beta 名称' }), 'Beta 名称');
  assert.equal(agentDisplayName({ id: 'custom_a', name: 'Alpha 名称' }), 'Alpha 名称');
  assert.equal(agentDisplayName({ id: 'custom_a' }), 'custom_a');
  assert.equal(agentDisplayName({ id: 'builtin:coding/scout', source: 'builtin_role', description: 'Long role description' }), 'builtin:coding/scout');
});


test('new workflow builder and disabled option availability enforce contracts', () => {
  const { buildNewWorkflowDefinition, isAgentOptionAvailable } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const def = buildNewWorkflowDefinition('kdk.demo', 'Demo');
  assert.equal(def.schemaVersion, 1);
  assert.equal(def.workflowId, 'kdk.demo');
  assert.equal(def.name, 'Demo');
  assert.equal(def.inputSchema.fields.brief.required, true);
  assert.equal(def.nodes.length, 1);
  assert.equal(def.nodes[0].kind, 'agent');
  assert.equal(def.nodes[0].roleId, 'coding/scout');
  assert.equal(isAgentOptionAvailable({ id: 'ok', effective_enabled: true }), true);
  assert.equal(isAgentOptionAvailable({ id: 'off', effective_enabled: false }), false);
});


test('team creation payload uses backend coordinationMode and Studio gate survives form reset', () => {
  const { buildCreateTeamPayload, shouldOpenStudioAfterCreate } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const payload = buildCreateTeamPayload('Pipeline 团队', 'pipeline', ['custom_a']);
  assert.equal(payload.coordinationMode, 'pipeline');
  assert.equal('mode' in payload, false);
  assert.deepEqual(JSON.parse(JSON.stringify(payload.members)), [{ agentId: 'custom_a' }]);
  assert.equal(shouldOpenStudioAfterCreate('kdk.new_flow', 'kdk.new_flow', true, true), true);
  assert.equal(shouldOpenStudioAfterCreate('', 'kdk.new_flow', true, true), false);
  assert.equal(shouldOpenStudioAfterCreate('kdk.other', 'kdk.new_flow', true, true), false);
});
