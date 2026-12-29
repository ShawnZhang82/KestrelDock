import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const readWeb = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('AgentConfigForm splits persona and basic sections with strict field separation', () => {
  const persona = readWeb('web/src/features/agents/PersonaConfigSection.tsx');
  const basic = readWeb('web/src/features/agents/BasicConfigSection.tsx');
  const container = readWeb('web/src/features/agents/AgentConfigForm.tsx');

  for (const needle of ['nickname', 'avatar', 'soul', 'persona_overlay', 'skills', 'tools_mode', 'mcp_tools_mode', 'AgentAvatar']) {
    assert.ok(persona.includes(needle), `Persona section should include ${needle}`);
  }
  assert.equal(persona.includes('permission_profile'), false, 'Persona section must not render permission_profile');
  assert.equal(persona.includes('model_backend'), false, 'Persona section must not render model_backend');
  assert.equal(persona.includes('extra_tools'), false, 'Persona section uses tools instead of legacy extra_tools checkboxes');

  for (const needle of ['permission_profile', 'data_policy', 'model_backend']) {
    assert.ok(basic.includes(needle), `Basic section should include ${needle}`);
  }
  assert.equal(basic.includes('persona_overlay'), false, 'Basic section must not render persona_overlay');
  assert.equal(basic.includes('v.soul'), false, 'Basic section must not render soul editor');

  assert.ok(container.includes("'persona' | 'basic' | 'versions'"));
  assert.ok(container.includes('data-agent-inner-tab="persona"'));
  assert.ok(container.includes('data-agent-inner-tab="basic"'));
  assert.ok(container.includes('onSubmit(next, scope)'));

  const allThree = `${container}\n${basic}\n${persona}`;
  for (const marker of [
    'data-permission-profile-card',
    'data-field="model-backend"',
    'data-field="mcp-tools-mode"',
    'data-subagent-policy',
    'data-extra-tool',
  ]) {
    assert.ok(allThree.includes(marker), `combined form should preserve ${marker}`);
  }
});

test('three consumers use buildAgentSaveRequest dispatch via shared save flow', () => {
  const quick = readWeb('web/src/features/chat/QuickAgentModal.tsx');
  const assistants = readWeb('web/src/features/agents/AssistantsPanel.tsx');
  const subagents = readWeb('web/src/features/agents/SubagentsPanel.tsx');
  for (const [name, src] of [['QuickAgentModal', quick], ['AssistantsPanel', assistants], ['SubagentsPanel', subagents]] as const) {
    assert.ok(src.includes('buildAgentSaveRequest'), `${name} uses buildAgentSaveRequest`);
    assert.ok(src.includes('updateAgentPersona'), `${name} can call updateAgentPersona`);
  }
});

test('basic tab footer warns that saving resets rollout on local agents', () => {
  const container = readWeb('web/src/features/agents/AgentConfigForm.tsx');
  assert.ok(container.includes('并清空灰度 rollout 策略'), 'basic footer explicitly warns about clearing rollout policy');
});

test('versions tab button is always clickable and non-governed agents get an explanatory panel', () => {
  const container = readWeb('web/src/features/agents/AgentConfigForm.tsx');
  const tags = container.match(/<button[^>]*data-agent-inner-tab="versions"[^>]*>/g) ?? [];
  assert.ok(tags.length >= 1, 'versions tab button exists');
  for (const tag of tags) assert.ok(!tag.includes('disabled'), `versions tab must never be disabled: ${tag}`);
  assert.ok(container.includes('data-version-panel-unavailable'), 'non-governed agents render explanatory panel inside versions tab');
  const panel = readWeb('web/src/features/agents/AgentVersionPanel.tsx');
  assert.equal(panel.includes('「基本配置」'), false, 'version panel no longer references retired tab label');
});

test('config modal keeps a fixed window size across tab switches instead of collapsing', () => {
  const modal = readWeb('web/src/components/ModalDialog.tsx');
  assert.ok(modal.includes('cardClassName'), 'ModalDialog supports cardClassName');
  for (const f of ['web/src/features/chat/QuickAgentModal.tsx', 'web/src/features/agents/AssistantsPanel.tsx', 'web/src/features/agents/SubagentsPanel.tsx']) {
    const src = readWeb(f);
    assert.ok(src.includes('cardClassName="agent-config-modal-card"'), `${f} passes fixed-height config modal class`);
  }
  const css = readWeb('web/src/styles/shell.css');
  assert.match(css, /\.kdk-modal-card\.agent-config-modal-card\s*\{[^}]*block-size:\s*min\(88dvh,\s*920px\)/, 'config modal card has fixed block-size');
});

test('chat bubbles render downloadable/openable file cards and clickable child-run chips', () => {
  const stage = readWeb('web/src/components/ConversationStage.tsx');
  assert.ok(stage.includes('data-chat-file-list'), 'ConversationStage renders chat file attachment list');
  assert.ok(stage.includes('f.downloadUrl') && stage.includes('f.previewUrl'), 'file cards link to download and preview URLs');
  assert.ok(stage.includes('onInspectRunById(c.run_id)'), 'child run chip opens run detail');
});
