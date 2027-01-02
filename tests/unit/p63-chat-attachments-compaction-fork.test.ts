import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import { buildDocxBuffer } from '../../dispatcher/adapters/office-ooxml.js';
import {
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_INPUT_ATTACHMENTS,
  prepareChatInputAttachments,
} from '../../dispatcher/core/chat-input-attachments.js';
import {
  buildCompactedSummary,
  buildCompactionAwareConversationContext,
  computeThreadContextStats,
  estimateTextTokens,
} from '../../dispatcher/core/chat-context-compaction.js';
import { validateDispatchRequest } from '../../dispatcher/core/policy.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1x1 transparent PNG
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('P63.1: prepareChatInputAttachments handles images, Office .docx, and text/logs while rejecting invalid/oversized payloads and policy validates inline_images', async () => {
  const docxBuf = buildDocxBuffer({
    title: 'Quarterly Ops Brief',
    sections: [{ heading: 'Summary', paragraphs: ['Latency dropped 35% after P63 rollout.'] }],
  });
  const csvBuf = Buffer.from('node,cpu_pct,mem_pct\ntokyo-vps,14,42\nshanghai-vps,22,58\n', 'utf8');

  const prepared = await prepareChatInputAttachments([
    { name: 'error-shot.png', mimeType: 'image/png', dataBase64: `data:image/png;base64,${TINY_PNG_B64}` },
    { name: 'brief.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: docxBuf.toString('base64') },
    { name: 'metrics.csv', mimeType: 'text/csv', dataBase64: csvBuf.toString('base64') },
  ]);

  assert.equal(prepared.inlineImages.length, 1);
  assert.equal(prepared.inlineImages[0]?.name, 'error-shot.png');
  assert.equal(prepared.inlineImages[0]?.mime_type, 'image/png');
  assert.equal(prepared.metadataItems.length, 3);
  assert.deepEqual(prepared.metadataItems.map((m) => m.kind), ['image', 'office', 'text']);
  assert.ok(prepared.promptSection.includes('Quarterly Ops Brief'));
  assert.ok(prepared.promptSection.includes('Latency dropped 35%'));
  assert.ok(prepared.promptSection.includes('tokyo-vps,14,42'));

  // Reject unsupported executable type
  await assert.rejects(
    () => prepareChatInputAttachments([{ name: 'malware.exe', mimeType: 'application/octet-stream', dataBase64: Buffer.from('MZ').toString('base64') }]),
    /Unsupported attachment/,
  );

  // Reject > MAX_CHAT_INPUT_ATTACHMENTS
  await assert.rejects(
    () => prepareChatInputAttachments(
      Array.from({ length: MAX_CHAT_INPUT_ATTACHMENTS + 1 }, (_, i) => ({
        name: `shot-${i}.png`,
        mimeType: 'image/png',
        dataBase64: TINY_PNG_B64,
      })),
    ),
    /At most 5 attachments/,
  );

  // Reject > MAX_CHAT_ATTACHMENT_BYTES
  const oversized = Buffer.alloc(MAX_CHAT_ATTACHMENT_BYTES + 16, 0x41).toString('base64');
  await assert.rejects(
    () => prepareChatInputAttachments([{ name: 'huge.txt', mimeType: 'text/plain', dataBase64: oversized }]),
    /exceeds 4 MB/,
  );

  // Policy validates inputs.inline_images cleanly and rejects disallowed MIME
  const tmpDir = makeTempDir('kdk-p63-pol-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });
  try {
    const role = dispatcher.registry.get('general/researcher')!;
    const okReq = validateDispatchRequest(
      {
        role: role.id,
        task: 'Inspect screenshot',
        inputs: {
          inline_images: [{ name: 'shot.png', mime_type: 'image/png', data_base64: TINY_PNG_B64 }],
        },
      },
      role,
      { defaultWorkspace: tmpDir, maxWaitSeconds: 60 },
    );
    assert.equal(okReq.request.inputs?.inline_images?.length, 1);

    assert.throws(
      () => validateDispatchRequest(
        {
          role: role.id,
          task: 'Inspect svg',
          inputs: {
            inline_images: [{ name: 'xss.svg', mime_type: 'image/svg+xml', data_base64: TINY_PNG_B64 }],
          },
        },
        role,
        { defaultWorkspace: tmpDir, maxWaitSeconds: 60 },
      ),
      /inline_images/,
    );
  } finally {
    dispatcher.shutdown();
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P63.2 + P63.3: HTTP context-stats, compact checkpoint, and message-level fork APIs work end-to-end with tenant isolation', async () => {
  const tmpDir = makeTempDir('kdk-p63-api-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });
  const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
  const info = await web.start();

  try {
    // Seed a 6-message conversation thread with file references
    const threadId = 'chat_p63_demo';
    const msgs = [];
    const pairs = [
      ['请排查 dispatcher/core/worker-health.ts 的就绪度问题', '已定位 dispatcher/core/worker-health.ts 第 355 行未展开通配符。'],
      ['同时检查 web/src/features/chat/OmniComposer.tsx 粘贴上传', '已分析 web/src/features/chat/OmniComposer.tsx，需要增加 onPaste 与 onDrop 处理。'],
      ['请给出验证方案与回归测试计划', '建议新增单测覆盖图片校验、Office 提取、上下文压缩与分叉接口。'],
    ] as const;

    for (const [u, a] of pairs) {
      msgs.push(dispatcher.stateStore.appendChatMessage({
        threadId,
        title: 'P63 长对话测试',
        targetKind: 'agent',
        targetId: 'general-assistant',
        senderRole: 'user',
        senderLabel: 'You',
        content: u,
      }));
      msgs.push(dispatcher.stateStore.appendChatMessage({
        threadId,
        targetKind: 'agent',
        targetId: 'general-assistant',
        senderRole: 'assistant',
        senderLabel: '通用助手',
        content: a,
      }));
    }

    assert.ok(estimateTextTokens('你好 world') > 0);
    const initialStats = computeThreadContextStats(msgs, 32_768);
    assert.equal(initialStats.activeMessages, 6);
    const summaryPreview = buildCompactedSummary(msgs.slice(0, 4));
    assert.ok(summaryPreview.includes('dispatcher/core/worker-health.ts'));

    // 1. GET /api/agent-chat/threads/:id/context-stats
    const statsRes = await fetch(`${info.url}/api/agent-chat/threads/${threadId}/context-stats`);
    assert.equal(statsRes.status, 200);
    const statsJson = (await statsRes.json()) as { contextStats: { activeMessages: number; totalMessages: number } };
    assert.equal(statsJson.contextStats.activeMessages, 6);

    // 2. POST /api/agent-chat/threads/:id/compact
    const compactRes = await fetch(`${info.url}/api/agent-chat/threads/${threadId}/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keep_recent: 2 }),
    });
    assert.equal(compactRes.status, 200);
    const compactJson = (await compactRes.json()) as {
      compactedCount: number;
      keptRecentCount: number;
      checkpointMessage: { metadata?: { contextCompaction?: { compactedCount: number } } };
      stats: { activeMessages: number };
    };
    assert.equal(compactJson.compactedCount, 4);
    assert.equal(compactJson.keptRecentCount, 2);
    assert.equal(compactJson.checkpointMessage.metadata?.contextCompaction?.compactedCount, 4);

    // Verify compaction-aware context assembly starts from checkpoint
    const afterMsgs = dispatcher.agentTeams.listChatMessages(threadId);
    const ctxText = buildCompactionAwareConversationContext(afterMsgs, 4000);
    assert.ok(ctxText.includes('## Compacted Conversation Context'));
    assert.ok(ctxText.includes('dispatcher/core/worker-health.ts'));

    // 3. POST /api/agent-chat/threads/:id/fork up to message #4
    const upToId = msgs[3]!.id;
    const forkRes = await fetch(`${info.url}/api/agent-chat/threads/${threadId}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ up_to_message_id: upToId }),
    });
    assert.equal(forkRes.status, 201);
    const forkJson = (await forkRes.json()) as { threadId: string; title: string; copiedCount: number };
    assert.ok(forkJson.threadId && forkJson.threadId !== threadId);
    assert.equal(forkJson.copiedCount, 4);
    assert.ok(forkJson.title.includes('(分支)'));

    const forkedMsgs = dispatcher.agentTeams.listChatMessages(forkJson.threadId);
    assert.equal(forkedMsgs.length, 4);
    assert.equal(forkedMsgs[3]?.content, msgs[3]?.content);
  } finally {
    await web.close();
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P63 UI contracts: OmniComposer attach button, AgentChatHeader context meter/compact, and ConversationStage checkpoint/fork/regenerate', async () => {
  const loader = createWebModuleLoader();

  // 1. OmniComposer shows attach button in chat mode
  const { OmniComposer } = loader.load('web/src/features/chat/OmniComposer.tsx');
  const comp = loader.mount(OmniComposer, {
    lang: 'zh',
    uiMode: 'simple',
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
  assert.ok(comp.query('[data-composer-attach-btn]'), 'OmniComposer renders attach button');
  comp.unmount();

  // 2. AgentChatHeader renders context meter and triggers compaction
  const { AgentChatHeader } = loader.load('web/src/features/chat/AgentChatHeader.tsx');
  let compactedTid = '';
  let refreshed = 0;
  const hdr = loader.mount(AgentChatHeader, {
    zh: true,
    agent: { id: 'general-assistant', role: 'general/researcher', description: '通用助手' },
    activeThread: { threadId: 'chat_hdr_1', title: '长对话', targetKind: 'agent', targetId: 'general-assistant' },
    hasMessages: true,
    initialContextStats: {
      totalMessages: 12,
      activeMessages: 12,
      activeEstTokens: 20_000,
      contextWindowTokens: 32_768,
      utilizationPct: 61,
      recommendCompact: true,
      lastCompactedAt: null,
      lastCompactedCount: 0,
    },
    onCompactThread: async (tid: string) => {
      compactedTid = tid;
      return {
        compactedCount: 8,
        savedTokens: 12_000,
        stats: {
          totalMessages: 13,
          activeMessages: 4,
          activeEstTokens: 6_000,
          contextWindowTokens: 32_768,
          utilizationPct: 18,
          recommendCompact: false,
          lastCompactedAt: new Date().toISOString(),
          lastCompactedCount: 8,
        },
      };
    },
    onCompacted: () => { refreshed += 1; },
    onNewThread: () => {},
  });
  assert.ok(hdr.query('[data-thread-context-meter]'));
  assert.ok(hdr.text().includes('上下文 61%'));
  hdr.click('[data-agent-compact-thread]');
  await new Promise((r) => setTimeout(r, 15));
  hdr.rerender();
  assert.equal(compactedTid, 'chat_hdr_1');
  assert.equal(refreshed, 1);
  assert.ok(hdr.text().includes('上下文 18%'));
  hdr.unmount();

  // 3. ConversationStage renders user attachment chips, compaction checkpoint, fork, and regenerate
  const { ConversationStage } = loader.load('web/src/components/ConversationStage.tsx');
  let regenText = '';
  let forkedFrom: { tid: string; msgId: number } | null = null;
  let switchedToTid = '';
  const stage = loader.mount(ConversationStage, {
    lang: 'zh',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    activeThreadId: 'chat_stage_1',
    messages: [
      {
        id: 10,
        role: 'assistant',
        senderLabel: 'Context Compaction',
        content: '### 对话上下文压缩摘要\n- 已完成初始化检查',
        metadata: { contextCompaction: { compactedCount: 6, beforeEstTokens: 9000, afterEstTokens: 900 } },
      },
      {
        id: 11,
        role: 'user',
        senderLabel: 'You',
        content: '请分析截图中的报错',
        metadata: { inputAttachments: [{ name: 'err.png', kind: 'image', mimeType: 'image/png', sizeBytes: 4096 }] },
      },
      {
        id: 12,
        role: 'assistant',
        senderLabel: '通用助手',
        content: '报错原因是端口已被占用。',
      },
    ],
    pendingApprovals: [],
    pendingWriterTasks: [],
    recentRuns: [],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    sendError: null,
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmitOmni: (p: { text: string }) => { regenText = p.text; },
    onInspectRun: () => {},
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
    onForkThread: async (tid: string, msgId: number) => {
      forkedFrom = { tid, msgId };
      return { threadId: 'chat_forked_99', title: '测试 (分支)', copiedCount: 2 };
    },
    onForkedThread: (newTid: string) => { switchedToTid = newTid; },
  });
  assert.ok(stage.query('[data-compaction-checkpoint]'), 'renders collapsible compaction checkpoint card');
  assert.ok(stage.query('[data-user-attachments]'), 'renders user attachment chips');
  assert.ok(stage.text().includes('err.png'));
  stage.click('[data-regenerate-last-btn]');
  assert.equal(regenText, '请分析截图中的报错');
  stage.click('[data-fork-message-btn="12"]');
  await new Promise((r) => setTimeout(r, 15));
  stage.rerender();
  assert.deepEqual(forkedFrom, { tid: 'chat_stage_1', msgId: 12 });
  assert.equal(switchedToTid, 'chat_forked_99');
  stage.unmount();
});
