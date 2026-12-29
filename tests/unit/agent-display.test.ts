import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_AVATAR_MAX,
  AGENT_NICKNAME_MAX,
  computeAgentDisplayName,
  defaultAvatarForAgent,
  hasRuntimeOverlayFields,
  validateAvatarValue,
  validateNickname,
} from '../../dispatcher/core/agent-display.js';
import { AgentDefinitionSchema } from '../../dispatcher/core/agent-registry.js';

test('validateNickname trims, allows clearing, and rejects overlong or control characters', () => {
  assert.equal(AGENT_NICKNAME_MAX, 32);
  assert.equal(validateNickname(' 小 K '), '小 K');
  assert.equal(validateNickname('   '), undefined);
  assert.equal(validateNickname(null), undefined);
  assert.equal(validateNickname(undefined), undefined);
  assert.throws(() => validateNickname('a'.repeat(33)), /Invalid agent nickname/);
  assert.throws(() => validateNickname('小K\n'), /Invalid agent nickname/);
  assert.throws(() => validateNickname(123), /Invalid agent nickname/);
});

test('validateAvatarValue supports preset, http(s) URL, and short emoji while blocking markup', () => {
  assert.equal(AGENT_AVATAR_MAX, 512);
  assert.equal(validateAvatarValue('preset:owl'), 'preset:owl');
  assert.equal(validateAvatarValue('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(validateAvatarValue('🦊'), '🦊');
  assert.equal(validateAvatarValue(''), undefined);
  assert.equal(validateAvatarValue('   '), undefined);
  assert.throws(() => validateAvatarValue('<svg onload=1>'), /Invalid agent avatar/);
  assert.throws(() => validateAvatarValue('preset:BAD SPACE!'), /Invalid agent avatar/);
  assert.throws(() => validateAvatarValue('a'.repeat(513)), /Invalid agent avatar/);
  assert.throws(() => validateAvatarValue('😀'.repeat(17)), /Invalid agent avatar/);
});

test('computeAgentDisplayName prioritizes nickname then assistant description then id', () => {
  assert.equal(computeAgentDisplayName({ id: 'a1', chat_exposure: 'assistant', description: '我的助手', nickname: '阿 K' }), '阿 K');
  assert.equal(computeAgentDisplayName({ id: 'a1', chat_exposure: 'assistant', description: '我的助手' }), '我的助手');
  assert.equal(computeAgentDisplayName({ id: 'a1', chat_exposure: 'subagent', description: '描述文字' }), 'a1');
  assert.equal(computeAgentDisplayName({ id: 'a1', chat_exposure: 'assistant', description: '  ' }), 'a1');
});

test('defaultAvatarForAgent and hasRuntimeOverlayFields follow identity isolation rules', () => {
  assert.equal(defaultAvatarForAgent('general-assistant'), '✦');
  assert.equal(defaultAvatarForAgent('ops-assistant'), '🛡');
  assert.equal(defaultAvatarForAgent('other'), '🤖');
  assert.equal(hasRuntimeOverlayFields(undefined), false);
  assert.equal(hasRuntimeOverlayFields({ nickname: 'x', avatar: 'preset:cat' }), false);
  assert.equal(hasRuntimeOverlayFields({ nickname: 'x', soul: 'y' }), true);
});

test('AgentDefinitionSchema accepts optional tools but rejects nickname in strict releases', () => {
  const base = { id: 'demo_agent', version: '1.0.0', owner: 'local', role: 'general/researcher' };
  const ok = AgentDefinitionSchema.safeParse({ ...base, tools: ['read', 'office_read'] });
  assert.equal(ok.success, true);
  assert.deepEqual(ok.success ? ok.data.tools : undefined, ['read', 'office_read']);
  assert.equal(AgentDefinitionSchema.safeParse({ ...base, nickname: '昵称' }).success, false);
  assert.equal(AgentDefinitionSchema.safeParse({ ...base, tools: ['Bad Tool!'] }).success, false);
});
