import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

test('normalizeReasoningModeSetting and reasoningModeBadgeLabel handle all levels and dirty storage safely', () => {
  const m = createWebModuleLoader().load('web/src/lib/subagent-cards.ts');
  for (const ok of ['', 'off', 'low', 'medium', 'high'] as const) {
    assert.equal(m.normalizeReasoningModeSetting(ok), ok);
  }
  for (const bad of [null, undefined, 'ultra', 'HIGH', 123 as unknown as string]) {
    assert.equal(m.normalizeReasoningModeSetting(bad), '');
  }
  assert.equal(m.reasoningModeBadgeLabel('off', 'zh'), '思考：关闭');
  assert.equal(m.reasoningModeBadgeLabel('low', 'zh'), '思考：轻量');
  assert.equal(m.reasoningModeBadgeLabel('medium', 'zh'), '思考：均衡');
  assert.equal(m.reasoningModeBadgeLabel('high', 'zh'), '思考：深度');
  assert.equal(m.reasoningModeBadgeLabel(undefined, 'zh'), '');
  assert.equal(m.reasoningModeBadgeLabel('ultra', 'zh'), '');
});

test('OmniComposer persists reasoning depth selection and ConversationStage renders reasoning badge on messages', () => {
  const loader = createWebModuleLoader({
    localStorage: { kdk_composer_reasoning_mode: 'medium' },
    mocks: {
      'lib/api': {
        api: {},
        artifactDownloadUrl: (id: string, name: string) => `/api/tasks/${id}/artifacts/${name}`,
      },
    },
  });

  const { OmniComposer } = loader.load('web/src/features/chat/OmniComposer.tsx');
  const comp = loader.mount(OmniComposer, {
    lang: 'zh',
    uiMode: 'pro',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmit: () => {},
    mode: 'agent',
    onModeChange: () => {},
    teamId: '',
    onTeamChange: () => {},
    arenaTeamIds: [],
    onArenaTeamsChange: () => {},
  });

  const select = comp.query('[data-reasoning-mode-select]');
  assert.ok(select, 'OmniComposer renders reasoning depth selector');
  assert.equal(select.props.value, 'medium', 'restores persisted reasoning mode from localStorage');
  select.props.onChange({ currentTarget: { value: 'high' } });
  assert.equal(loader.storage.get('kdk_composer_reasoning_mode'), 'high', 'persists changed reasoning mode');
  comp.unmount();

  const { ConversationStage } = loader.load('web/src/components/ConversationStage.tsx');
  const stage = loader.mount(ConversationStage, {
    lang: 'zh',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    messages: [{ id: 1, role: 'assistant', content: '深度分析结果', metadata: { reasoningMode: 'high' } }],
    pendingApprovals: [],
    pendingWriterTasks: [],
    recentRuns: [],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    sendError: null,
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmitOmni: () => {},
    onInspectRun: () => {},
    onInspectRunById: () => {},
    onInspectWriter: () => {},
    onPreviewArtifact: () => {},
    onOpenInbox: () => {},
    onSwitchWorkbench: () => {},
    composerMode: 'agent',
    onComposerModeChange: () => {},
    selectedTeamId: '',
    onSelectTeam: () => {},
    arenaTeamIds: [],
    onArenaTeamIdsChange: () => {},
  });
  const badge = stage.query('[data-reasoning-badge]');
  assert.ok(badge, 'ConversationStage renders reasoning badge on message with metadata.reasoningMode');
  assert.ok(stage.text().includes('思考：深度'));
  stage.unmount();

  const css = fs.readFileSync('web/src/styles/shell.css', 'utf8');
  assert.match(css, /\.composer-selectors\s*\{[^}]*min-width:\s*0/, 'composer-selectors must be allowed to shrink');
  assert.match(css, /\.composer-toolbar\s*>\s*button\s*\{[^}]*margin-left:\s*auto/, 'toolbar action buttons must align right when wrapping');
});
