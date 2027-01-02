import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function loadPureTsModule(relPath: string): Record<string, any> {
  return createWebModuleLoader().load(relPath);
}

test('P58.1: extractToolProgressFromEvents records bounded recentSteps & completedTools and formatElapsedDuration formats cleanly', () => {
  const { extractToolProgressFromEvents, formatElapsedDuration } = loadPureTsModule('web/src/lib/chat-workflow-launch.ts');

  assert.equal(formatElapsedDuration(-5), '0s');
  assert.equal(formatElapsedDuration(0), '0s');
  assert.equal(formatElapsedDuration(45), '45s');
  assert.equal(formatElapsedDuration(65), '1m 05s');
  assert.equal(formatElapsedDuration(3725), '1h 02m');

  const events = [
    { eventType: 'worker_log', payload: { type: 'worker_log', message: '[generic_agent] turn=1/20' } },
    { eventType: 'cli_worker_acp_tool', payload: { toolCallId: 'tc1', title: 'Bash: check disk', status: 'in_progress' } },
    { eventType: 'cli_worker_acp_tool', payload: { toolCallId: 'tc1', title: 'Bash: check disk', status: 'completed' } },
    { eventType: 'cli_worker_acp_tool', payload: { toolCallId: 'tc2', title: 'Bash: bad cmd', status: 'in_progress' } },
    { eventType: 'cli_worker_acp_tool', payload: { toolCallId: 'tc2', title: 'Bash: bad cmd', status: 'failed' } },
    { eventType: 'tool_call_state_changed', payload: { eventType: 'tool_call_state_changed', details: { state: 'waiting_tool', tool: 'ops_node_status' } } },
    { eventType: 'collaboration_tool_result', payload: { type: 'collaboration_tool_result', tool: 'ops_node_status', status: 'succeeded' } },
    { eventType: 'tool_call_state_changed', payload: { eventType: 'tool_call_state_changed', details: { state: 'waiting_tool', tool: 'ops_storage_overview' } } },
  ];
  const info = extractToolProgressFromEvents(events);
  assert.equal(info.phase, 'tool');
  assert.equal(info.tool, 'ops_storage_overview');
  assert.equal(info.completedTools, 3);
  assert.equal(info.recentSteps.length, 5);
  assert.deepEqual(
    Array.from(info.recentSteps, (s: any) => `${s.label}:${s.status}`),
    [
      'Turn 1:done',
      'Bash: check disk:done',
      'Bash: bad cmd:error',
      'ops_node_status:done',
      'ops_storage_overview:running',
    ],
  );

  // Verify recentSteps is bounded to the latest 6 entries even with many events.
  const manyEvents = Array.from({ length: 12 }, (_, idx) => ({
    eventType: 'cli_worker_acp_tool',
    payload: { toolCallId: `k${idx}`, title: `step-${idx}`, status: 'completed' },
  }));
  const bounded = extractToolProgressFromEvents(manyEvents);
  assert.equal(bounded.completedTools, 12);
  assert.equal(bounded.recentSteps.length, 6);
  assert.equal(bounded.recentSteps[0].label, 'step-6');
  assert.equal(bounded.recentSteps[5].label, 'step-11');
});

test('P58.2: classifyArtifactPreviewKind & canQuickPreviewInDrawer cover code, diff, html, media, and binary files', () => {
  const { classifyArtifactPreviewKind, canQuickPreviewInDrawer } = loadPureTsModule('web/src/lib/artifact-preview.ts');

  assert.equal(classifyArtifactPreviewKind('report.md'), 'text');
  assert.equal(classifyArtifactPreviewKind('App.tsx'), 'text');
  assert.equal(classifyArtifactPreviewKind('styles.css'), 'text');
  assert.equal(classifyArtifactPreviewKind('schema.sql'), 'text');
  assert.equal(classifyArtifactPreviewKind('changes.diff'), 'diff');
  assert.equal(classifyArtifactPreviewKind('fix.patch'), 'diff');
  assert.equal(classifyArtifactPreviewKind('index.html'), 'html');
  assert.equal(classifyArtifactPreviewKind('diagram.svg'), 'image');
  assert.equal(classifyArtifactPreviewKind('preview.webp'), 'image');
  assert.equal(classifyArtifactPreviewKind('demo.mp4'), 'video');
  assert.equal(classifyArtifactPreviewKind('deck.pptx'), 'binary');
  assert.equal(classifyArtifactPreviewKind('sheet.xlsx'), 'binary');

  assert.equal(canQuickPreviewInDrawer('report.md'), true);
  assert.equal(canQuickPreviewInDrawer('index.html'), true);
  assert.equal(canQuickPreviewInDrawer('changes.diff'), true);
  assert.equal(canQuickPreviewInDrawer('deck.pptx'), false);
});

test('P58.4: getStarterPrompts returns 3 tailored prompts across general, ops, custom agent, and group chat in zh/en', () => {
  const { getStarterPrompts } = loadPureTsModule('web/src/lib/starter-prompts.ts');

  const cases = [
    { lang: 'zh', mode: 'agent', agentId: 'general-assistant' },
    { lang: 'en', mode: 'agent', agentId: 'general-assistant' },
    { lang: 'zh', mode: 'agent', agentId: 'ops-assistant' },
    { lang: 'en', mode: 'agent', agentId: 'ops-assistant' },
    { lang: 'zh', mode: 'agent', agentId: 'custom-researcher' },
    { lang: 'en', mode: 'agent', agentId: 'custom-researcher' },
    { lang: 'zh', mode: 'team', agentId: null },
    { lang: 'en', mode: 'team', agentId: null },
  ] as const;

  for (const c of cases) {
    const items = getStarterPrompts(c);
    assert.equal(items.length, 3, `expected 3 prompts for ${JSON.stringify(c)}`);
    const ids = new Set(items.map((x: any) => x.id));
    assert.equal(ids.size, 3, 'prompt ids should be unique');
    for (const item of items) {
      assert.ok(typeof item.badge === 'string' && item.badge.trim().length > 0);
      assert.ok(typeof item.title === 'string' && item.title.trim().length > 0);
      assert.ok(typeof item.prompt === 'string' && item.prompt.trim().length > 10);
    }
  }
});

test('P58 behavioral UI contracts: live trace disclosure, starter prompt prefill, drawer preview, and rollback button gating', () => {
  const loader = createWebModuleLoader({
    mocks: {
      'lib/api': {
        api: { getArtifactText: async () => ({ content: '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n' }) },
        artifactDownloadUrl: (id: string, name: string, inline?: boolean) => `/api/tasks/${id}/artifacts/${name}${inline ? '?inline=1' : ''}`,
      },
    },
  });

  const { ConversationStage } = loader.load('web/src/components/ConversationStage.tsx');
  const stage = loader.mount(ConversationStage, {
    lang: 'zh',
    uiMode: 'simple',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    messages: [],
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

  assert.ok(stage.query('[data-starter-prompts]'), 'empty thread renders starter prompts');
  assert.equal(stage.queryAll('[data-starter-prompt-id]').length, 3);

  // Active sending state renders elapsed timer, trace disclosure, and streamed Markdown bubble
  stage.rerender({
    lang: 'zh',
    uiMode: 'simple',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    messages: [{ id: 1, role: 'user', content: 'hi', files: [{ name: 'changes.diff', source: 'artifact', runId: 'run_1' }] }],
    pendingApprovals: [],
    pendingWriterTasks: [],
    recentRuns: [],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: true,
    workingProgress: {
      runId: 'run_1',
      nodeId: 'local',
      info: { phase: 'tool', tool: 'grep', completedTools: 1, recentSteps: [{ label: 'grep', status: 'running' }] },
      streamedText: '实时流式输出内容',
      liveUsage: {
        promptTokens: 1500,
        completionTokens: 500,
        totalTokens: 2000,
        estimatedOutputTokens: 120,
        model: 'gpt-4o-mini',
        estimatedCostUsd: 0.0005,
      },
    },
    sendError: 'fetch failed: connect ECONNREFUSED 127.0.0.1:8080',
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
  assert.ok(stage.query('[data-working-elapsed]'), 'active sending renders live elapsed counter');
  assert.ok(stage.query('[data-working-token-meter]'), 'active sending renders live token & cost meter');
  assert.ok(stage.text().includes('2.0k tok') && stage.text().includes('~$0.0005'), 'token meter formats reported tokens and estimated USD cost');
  assert.ok(stage.query('[data-working-trace]'), 'active sending renders native <details> live trace');
  assert.ok(stage.query('[data-working-stream-text]'), 'active sending renders live streamed text');
  assert.ok(stage.text().includes('实时流式输出内容'), 'live streamed text content is rendered');
  assert.ok(stage.query('[data-chat-error-recovery]'), 'sendError renders actionable error recovery card');
  stage.unmount();

  // ArtifactPreviewBody shows rollback button only for changes.diff / patch.diff, not regular report.md
  const { ArtifactPreviewBody } = loader.load('web/src/features/artifacts/ArtifactPreviewDrawer.tsx');
  const diffDrawer = loader.mount(ArtifactPreviewBody, {
    lang: 'zh',
    artifact: { taskRunId: 'run_1', name: 'changes.diff' },
  });
  assert.ok(diffDrawer.query('[data-artifact-rollback-btn]'), 'changes.diff renders rollback button');
  diffDrawer.rerender({ lang: 'zh', artifact: { taskRunId: 'run_1', name: 'report.md' } });
  assert.equal(diffDrawer.query('[data-artifact-rollback-btn]'), null, 'report.md does not render rollback button');
  diffDrawer.unmount();

  // token-cost helper formats local $0 and TaskDetailModal breakdown cleanly
  const tc = loader.load('web/src/lib/token-cost.ts');
  assert.equal(tc.formatLiveTokenMeter({ estimatedOutputTokens: 42 }, true), '~42 tok');
  assert.equal(tc.formatLiveTokenMeter({ totalTokens: 1200, estimatedCostUsd: 0 }, true), '1.2k tok · 本地免费');
  const breakdown = tc.formatTaskTokenBreakdown(
    { promptTokens: 2000, completionTokens: 500, cachedTokens: 400 },
    'gpt-4o-mini',
    true,
  );
  assert.ok(breakdown.tokenSummary?.includes('2.5k') && breakdown.tokenSummary?.includes('缓存 400'));
  assert.ok(breakdown.costSummary?.startsWith('~$'));
});
