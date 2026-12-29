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
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('daily chat predicate and default selection include only enabled assistants', () => {
  const { isDailyChatAgent, pickDefaultChatAgentId } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const general = { id: 'general-assistant', source: 'builtin_role', chat_exposure: 'assistant', effective_enabled: true };
  const custom = { id: 'my_helper', source: 'local_registry', chat_exposure: 'assistant', effective_enabled: true };
  const builtin = { id: 'builtin:coding/scout', source: 'builtin_role', chat_exposure: 'subagent', effective_enabled: true };
  const disabled = { id: 'my_disabled', source: 'local_registry', chat_exposure: 'assistant', effective_enabled: false };
  assert.equal(isDailyChatAgent(general), true);
  assert.equal(isDailyChatAgent(custom), true);
  assert.equal(isDailyChatAgent(builtin), false);
  assert.equal(isDailyChatAgent(disabled), false);
  const list = [general, custom, builtin, disabled];
  assert.equal(pickDefaultChatAgentId('', list), 'general-assistant');
  const alphaCustom = { id: 'alpha_custom', chat_exposure: 'assistant', effective_enabled: true };
  assert.equal(pickDefaultChatAgentId('', [alphaCustom, general]), 'general-assistant');
  assert.equal(pickDefaultChatAgentId('builtin:coding/scout', list), 'general-assistant');
  assert.equal(pickDefaultChatAgentId('my_helper', list), 'my_helper');
});

test('appendable thread ID prevents cross-target history mixing', () => {
  const { resolveAppendableThreadId } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const threads = [{ threadId: 'old_scout', targetKind: 'agent', targetId: 'builtin:coding/scout' }];
  assert.equal(resolveAppendableThreadId('old_scout', threads, { mode: 'agent', agentId: 'general-assistant' }), undefined);
  assert.equal(resolveAppendableThreadId('old_scout', threads, { mode: 'agent', agentId: 'builtin:coding/scout' }), 'old_scout');
  assert.equal(resolveAppendableThreadId(null, threads, { mode: 'agent', agentId: 'general-assistant' }), undefined);
});

test('chatAgentLabel uses friendly General Assistant and custom descriptions', () => {
  const { chatAgentLabel } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(chatAgentLabel({ id: 'general-assistant', chat_exposure: 'assistant', description: '通用助手（日常对话）' }), '通用助手（日常对话）');
  assert.equal(chatAgentLabel({ id: 'my_helper', source: 'local_registry', chat_exposure: 'assistant', description: '我的日常助手' }), '我的日常助手');
});

test('chatAgentCompactLabel produces short dropdown labels instead of long descriptions', () => {
  const { chatAgentCompactLabel } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(chatAgentCompactLabel({ id: 'general-assistant', description: '通用助手（日常对话）' }), '通用助手');
  const treeCompact = chatAgentCompactLabel({ id: 'kimi_code_assistant', description: '直接调用本机 kimi_code ACP Worker 回复的对话助手' });
  assert.notEqual(treeCompact, 'kimi_code_assistant', 'tree shows friendly display label rather than raw ID');
  assert.ok(treeCompact.length <= 24);
  assert.equal(chatAgentCompactLabel({ id: 'kimi_code_assistant', nickname: '小K', description: '长描述' }), '小K');
  assert.equal(chatAgentCompactLabel({ id: 'my_helper', name: '小K' }), '小K');
  const longLabel = chatAgentCompactLabel({ id: 'x', name: '这是一个非常非常非常长的助手名称超过限制长度' });
  assert.ok(longLabel.length <= 24, `expected label <=24 chars, got ${longLabel}`);
});

test('Agent selection uses left Agent tree while composer shows active agent compact label', () => {
  const composer = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/chat/OmniComposer.tsx'), 'utf8');
  assert.ok(composer.includes('chatAgentCompactLabel'));
  assert.equal(composer.includes('composer-agent-select'), false, 'legacy composer dropdown replaced by AgentChatTree');
  const tree = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/chat/AgentChatTree.tsx'), 'utf8');
  assert.ok(tree.includes('data-tree-agent='));
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  assert.match(css, /\.tree-node-main\s*\{/);
});
