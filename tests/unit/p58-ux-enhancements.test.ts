import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relPath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relPath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  new vm.Script(output).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  return mod.exports;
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

test('P58 UI wiring: live trace disclosure, drawer quick-preview button, HTML preview, and prefill-only starter prompts', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
  const stage = read('web/src/components/ConversationStage.tsx');
  const composer = read('web/src/features/chat/OmniComposer.tsx');
  const drawer = read('web/src/features/artifacts/ArtifactPreviewDrawer.tsx');
  const hook = read('web/src/hooks/useWorkingProgress.ts');

  assert.ok(stage.includes('data-working-elapsed'), 'ConversationStage shows live elapsed counter');
  assert.ok(stage.includes('<details class="working-trace-details" data-working-trace>'), 'ConversationStage uses native <details> disclosure for live trace');
  assert.ok(stage.includes('data-chat-file-drawer-preview'), 'ConversationStage offers in-drawer artifact preview button');
  assert.ok(stage.includes("f.source === 'workspace'"), 'ConversationStage passes workspace downloadUrl/previewUrl to drawer preview');
  assert.ok(stage.includes('[sending, activeThreadId]'), 'ConversationStage resets elapsedSec when switching threads');
  assert.ok(stage.includes('data-starter-prompts'), 'ConversationStage renders starter prompts on empty threads');
  assert.ok(composer.includes('prefillRequest'), 'OmniComposer supports prefill without auto-submitting');
  assert.ok(drawer.includes('classifyArtifactPreviewKind'), 'ArtifactPreviewDrawer uses shared artifact classifier');
  assert.ok(drawer.includes('artifact.downloadUrl'), 'ArtifactPreviewDrawer supports direct workspace file preview URLs');
  assert.ok(drawer.includes('tabIndex={0} role="region"'), 'ArtifactPreviewDrawer code/diff block is keyboard-scrollable');
  assert.ok(hook.includes('runId: targetTask.run_id'), 'useWorkingProgress exposes active runId for direct trace inspection');
});
