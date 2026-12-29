import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const ROOT = process.cwd();

function loadPureTsModule(relPath: string): Record<string, any> {
  const filename = path.join(ROOT, relPath);
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  const req = (id: string) => {
    if (!id.startsWith('.')) throw new Error(`Unexpected runtime import: ${id}`);
    return {};
  };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, req);
  return mod.exports;
}

test('display names prioritize nickname and keep tree/header label unified', () => {
  const { agentDisplayName, chatAgentLabel, chatAgentCompactLabel } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(agentDisplayName({ id: 'x', nickname: '昵称喵', display_name: '显示名', description: '简介', chat_exposure: 'assistant' }), '昵称喵');
  assert.equal(agentDisplayName({ id: 'x', display_name: '显示名', description: '简介', chat_exposure: 'assistant' }), '显示名');
  assert.equal(chatAgentLabel({ id: 'general-assistant', nickname: '小助手', chat_exposure: 'assistant' }), '小助手');
  assert.equal(chatAgentLabel({ id: 'general-assistant', description: '通用助手（日常对话）' }), '通用助手（日常对话）');
  const compact = chatAgentCompactLabel({
    id: 'kimi_code_assistant',
    display_name: '直接调用本机 Kimi 的助手',
    description: '直接调用本机 Kimi 的助手',
  });
  assert.equal(compact, '直接调用本机 Kimi 的助手');
  assert.equal(chatAgentCompactLabel({ id: 'general-assistant', nickname: '小助' }), '小助');
  assert.equal(chatAgentCompactLabel({ id: 'general-assistant' }), '通用助手');
});

test('resolveAvatarRenderSpec handles preset, image, emoji, and fallback', () => {
  const { resolveAvatarRenderSpec, defaultAvatarForAgent } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(defaultAvatarForAgent('general-assistant'), '✦');
  assert.deepEqual(
    { ...resolveAvatarRenderSpec('https://a.com/1.png', 'x') },
    { kind: 'image', value: 'https://a.com/1.png', fallbackEmoji: '🤖' },
  );
  const preset = resolveAvatarRenderSpec('preset:owl', 'x');
  assert.equal(preset.kind, 'preset');
  assert.equal(preset.value, 'owl');
  assert.deepEqual({ ...resolveAvatarRenderSpec(undefined, 'ops-assistant') }, { kind: 'emoji', value: '🛡', fallbackEmoji: '🛡' });
});

test('resolveBubbleSenderDisplay refreshes legacy raw-id bubbles and preserves group member labels', () => {
  const { resolveBubbleSenderDisplay } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const agents = [{ id: 'my_agent', nickname: '新昵称', avatar: '🦊', display_name: '新昵称' }];
  assert.deepEqual(
    { ...resolveBubbleSenderDisplay({ senderLabel: 'my_agent', targetId: 'my_agent' }, agents) },
    { label: '新昵称', avatar: '🦊', agentId: 'my_agent' },
  );
  const group = resolveBubbleSenderDisplay(
    { senderLabel: '群昵称', targetId: 'team_1', metadata: { speakerMemberId: 'm1', groupTurnId: 'gt1', agentId: 'my_agent' } },
    agents,
  );
  assert.equal(group.label, '群昵称');
  assert.equal(group.avatar, '🦊');

  const unknownAgent = resolveBubbleSenderDisplay({ senderLabel: '某个助手', targetId: 'gone', metadata: { senderAvatar: '🐼' } }, agents);
  assert.equal(unknownAgent.label, '某个助手');
  assert.equal(unknownAgent.avatar, '🐼');
});
