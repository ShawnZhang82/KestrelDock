import fsSync from 'node:fs';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractAcpSessionUpdateText, extractAcpToolProgress } from '../../dispatcher/core/acp-utils.js';
import { GroupChatOrchestrator, buildGroupLiveProgressText } from '../../dispatcher/core/group-chat-orchestrator.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import ts from 'typescript';
import vm from 'node:vm';
function loadExtractToolProgress(): (events: Array<{ eventType?: string; payload?: Record<string, unknown> }>) => { phase: string; tool: string | null } {
  const filename = path.resolve(process.cwd(), 'web/src/lib/chat-workflow-launch.ts');
  const js = ts.transpileModule(fsSync.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 }, fileName: filename }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new vm.Script(js).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  return mod.exports['extractToolProgressFromEvents'] as never;
}
const extractToolProgressFromEvents = loadExtractToolProgress();

test('ACP tool_call and tool_call_update are extracted for progress without polluting streamed prose', () => {
  const toolCall = {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc_1',
    title: 'Bash: playwright test match3',
    kind: 'execute',
    status: 'in_progress',
  };
  assert.equal(extractAcpSessionUpdateText(toolCall), '', 'tool calls must not be appended to final summary text');
  const tp = extractAcpToolProgress(toolCall);
  assert.ok(tp, 'tool progress extracted');
  assert.equal(tp!.title, 'Bash: playwright test match3');
  assert.equal(tp!.status, 'in_progress');
  assert.equal(tp!.toolCallId, 'tc_1');

  const update = extractAcpToolProgress({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', title: 'Bash' });
  assert.equal(update?.status, 'completed');
  assert.equal(extractAcpToolProgress({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }), null);
});

test('buildGroupLiveProgressText shows elapsed, latest tool action and stall warning after long silence', () => {
  const now = Date.parse('2026-12-30T10:50:00.000Z');
  const startedAtMs = now - 125_000;
  const events = [
    { eventType: 'cli_worker_acp_tool', ts: new Date(now - 200_000).toISOString(), payload: { title: 'Playwright E2E', status: 'in_progress' } },
  ];
  const text = buildGroupLiveProgressText({ events, startedAtMs, nowMs: now, timeoutMs: 1200_000, label: 'Kimi' });
  assert.ok(text.includes('2m'), `shows elapsed minutes: ${text}`);
  assert.ok(text.includes('Playwright E2E'), 'shows current tool title');
  assert.ok(text.includes('⚠️'), 'warns about silent gap so user knows it is still alive');

  const freshEvents = [{ eventType: 'pi_tool_call', ts: new Date(now - 2000).toISOString(), payload: { tool: 'edit' } }];
  const freshText = buildGroupLiveProgressText({ events: freshEvents, startedAtMs, nowMs: now, timeoutMs: 1200_000, label: 'Kimi' });
  assert.ok(!freshText.includes('⚠️'), 'no stall warning when events are fresh');
});

test('web extractToolProgressFromEvents surfaces active ACP tools for single-chat live progress', () => {
  const info = extractToolProgressFromEvents([
    { eventType: 'cli_worker_acp_tool', payload: { toolCallId: 't1', title: 'bash: run test', status: 'in_progress' } },
  ]);
  assert.ok(JSON.stringify(info).includes('bash: run test'));
});

test('group all_discuss turn updates ONE live progress bubble in place and final summary carries childRuns', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-grp-live-bubble-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  let liveUpdates = 0;
  const origUpdate = store.updateChatMessageContent.bind(store);
  store.updateChatMessageContent = (id, patch) => {
    if (patch.metadata && patch.metadata['stage'] === 'progress') liveUpdates += 1;
    return origUpdate(id, patch);
  };
  try {
    store.replaceGroupMembers('gth_disc', {
      members: [
        { memberKey: 'lead', agentId: 'general-assistant', roleId: 'general/researcher', label: '旺财', isCoordinator: true },
        { memberKey: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi', isCoordinator: false },
      ],
      policy: 'all_discuss',
    });
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '综合讨论结论与游戏文件路径' };
        if (!store.getTask('run_live_m1')) {
          store.createTask({ runId: 'run_live_m1', role: 'general/kimi_code_writer', task: 't', requestJson: '{}', affinityKey: 'a', batchId: null, priority: 0, maxRetries: 0, timeoutSeconds: 300, sourceWorkspace: dir });
        }
        p.onTaskDispatched?.('run_live_m1');
        store.appendEvent('run_live_m1', 'cli_worker_acp_tool', { toolCallId: 't1', title: '编写 match3.html', status: 'in_progress' });
        await new Promise((r) => setTimeout(r, 80));
        return { taskRunId: 'run_live_m1', status: 'succeeded', summary: '已完成三消游戏 match3.html' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_disc', prompt: '设计一款三消游戏', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 0, progressIntervalMs: 12, discussionRounds: 1 });

    assert.ok(liveUpdates >= 1, `live progress bubble should be updated while task runs (got ${liveUpdates})`);
    const msgs = store.listChatMessages('gth_disc', { limit: 50 }).filter((m) => m.senderRole === 'assistant');
    assert.equal(msgs.length, 2, `no spam bubbles: one member bubble + one summary bubble, got ${msgs.length}`);
    const memberBubble = msgs.find((m) => m.metadata['speakerKind'] === 'member')!;
    assert.equal(memberBubble.metadata['stage'], 'reply');
    assert.equal(memberBubble.metadata['taskRunId'], 'run_live_m1');
    assert.equal(memberBubble.metadata['status'], 'succeeded');
    assert.equal(memberBubble.content, '已完成三消游戏 match3.html');
    const summaryBubble = msgs.find((m) => m.metadata['stage'] === 'summary')!;
    const childRuns = summaryBubble.metadata['childRuns'] as Array<{ run_id: string }>;
    assert.ok(Array.isArray(childRuns) && childRuns.some((c) => c.run_id === 'run_live_m1'), 'summary bubble carries childRuns for file cards');
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
